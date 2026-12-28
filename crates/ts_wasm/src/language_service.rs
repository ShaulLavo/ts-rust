//! A message-driven editor host. The native server's thread and timer loops are not needed here.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use serde_json::Value;
use ts_goport::api::proto::new_diagnostic_responses;
use ts_goport::ast::{FileText, source_file_file_name, source_file_text};
use ts_goport::core::Diagnostic;
use ts_goport::execute::tsc::{System, new_os_system};
use ts_goport::frontend::compiler::{self, ProgramOptions};
use ts_goport::frontend::json::json_marshal;
use ts_goport::frontend::tsoptions::ParsedCommandLine;
use ts_goport::frontend::vfs::{Fs, OsOverride, install_os_override};
use ts_goport::gostd::{Context, context};
use ts_goport::jsonrpc::{
    CODE_INTERNAL_ERROR, CODE_INVALID_PARAMS, CODE_METHOD_NOT_FOUND, CODE_PARSE_ERROR,
};
use ts_goport::ls::{self, lsconv, lsutil};
use ts_goport::lsp::lsproto;
use ts_goport::options::Tristate;
use ts_goport::program::ls_program;
use ts_goport::project::{self, ParseCache};
use ts_goport::sourcemap;

use crate::host;

enum ServiceError {
    Parse(String),
    InvalidParams(String),
    MethodNotFound(String),
    Internal(String),
    RequestFailed(String),
    OutsideProject,
    Configuration { message: String, diagnostics: Value },
}

impl From<String> for ServiceError {
    fn from(message: String) -> Self {
        Self::InvalidParams(message)
    }
}
impl From<&str> for ServiceError {
    fn from(message: &str) -> Self {
        Self::InvalidParams(message.into())
    }
}
impl ServiceError {
    fn response(self) -> String {
        let (code, message, data) = match self {
            Self::Parse(message) => (CODE_PARSE_ERROR, message, Value::Null),
            Self::InvalidParams(message) => (CODE_INVALID_PARAMS, message, Value::Null),
            Self::MethodNotFound(method) => (
                CODE_METHOD_NOT_FOUND,
                format!("unsupported language service method: {method}"),
                Value::Null,
            ),
            Self::RequestFailed(message) => {
                (lsproto::ErrorCode::REQUEST_FAILED.0, message, Value::Null)
            }
            Self::OutsideProject => (
                CODE_INVALID_PARAMS,
                "document is not part of the program".into(),
                serde_json::json!({"outsideProject":true}),
            ),
            Self::Internal(message) => (CODE_INTERNAL_ERROR, message, Value::Null),
            Self::Configuration {
                message,
                diagnostics,
            } => (
                CODE_INVALID_PARAMS,
                message,
                serde_json::json!({"diagnostics": diagnostics}),
            ),
        };
        serde_json::json!({"error": {"code": code, "message": message, "data": data}}).to_string()
    }
}

fn check_config(diagnostics: &[Diagnostic]) -> Result<(), ServiceError> {
    if !diagnostics
        .iter()
        .any(|diagnostic| diagnostic.category() == ts_goport::diagnostics::Category::Error)
    {
        return Ok(());
    }
    let diagnostics = new_diagnostic_responses(diagnostics);
    let message = diagnostics
        .iter()
        .map(|diagnostic| format!("TS{}: {}", diagnostic.code, diagnostic.text))
        .collect::<Vec<_>>()
        .join("\n");
    let json = json_marshal(&diagnostics, &[])
        .map_err(|error| ServiceError::Internal(error.to_string()))?;
    let diagnostics =
        serde_json::from_str(&json).map_err(|error| ServiceError::Internal(error.to_string()))?;
    Err(ServiceError::Configuration {
        message,
        diagnostics,
    })
}

mod navigation;
mod projects;
mod requests;
use projects::{Project, Projects};
use requests::{Method, decode, dispatch};

type LineMaps = Rc<RefCell<HashMap<String, Rc<lsconv::LSPLineMap>>>>;

pub struct Service {
    cwd: String,
    args: Vec<String>,
    context: Context,
    projects: Projects,
    parse_cache: Rc<ParseCache>,
    line_maps: LineMaps,
}

impl Service {
    fn new(request: &Value) -> Result<Self, ServiceError> {
        let cwd = request.get("cwd").and_then(Value::as_str).unwrap_or("/");
        if !cwd.starts_with('/') {
            return Err("cwd must be an absolute path".into());
        }
        let args: Vec<String> =
            serde_json::from_value(request["args"].clone()).map_err(|error| error.to_string())?;
        let capabilities = decode::<lsproto::ClientCapabilities>(
            request
                .get("capabilities")
                .unwrap_or(&serde_json::json!({})),
        )?;
        let context = lsproto::with_client_capabilities(
            &context::background(),
            Arc::new(lsproto::ClientCapabilities::resolve(Some(&capabilities))),
        );
        if ts_goport::frontend::vfs::os_override_installed() {
            return Err("each WASM instance owns one language service".into());
        }
        let case_sensitive = !request["caseInsensitive"].as_bool().unwrap_or(false);
        let _ = host::CASE_SENSITIVE.set(case_sensitive);
        install_os_override(OsOverride {
            fs: Arc::new(|| Rc::new(host::HostFs::new()) as Rc<dyn Fs>),
            current_directory: cwd.into(),
        });
        ts_goport::ast::set_editor_process();
        Ok(Self {
            cwd: cwd.into(),
            args,
            context,
            projects: Projects::default(),
            parse_cache: project::new_parse_cache(project::RefCountCacheOptions::default()),
            line_maps: Rc::default(),
        })
    }

    fn invalidate(&mut self, request: &Value) -> Result<(), ServiceError> {
        if let Some(open) = request.get("openFiles") {
            let files: Vec<String> =
                serde_json::from_value(open.clone()).map_err(|error| error.to_string())?;
            self.projects.set_open(&files);
        }
        self.line_maps.borrow_mut().clear();
        self.projects.invalidate();
        Ok(())
    }

    fn prepare(&mut self, file: &str) -> Result<Project, ServiceError> {
        self.projects.for_file(
            file,
            &self.cwd,
            &self.args,
            &self.parse_cache,
            &self.line_maps,
        )
    }

    fn symbols(&mut self, params: &Value) -> Result<String, ServiceError> {
        let fs = host::HostFs::new();
        self.projects.refresh_symbol_files(
            &self.cwd,
            &self.args,
            &self.parse_cache,
            &self.line_maps,
        )?;
        if self.projects.is_empty() && (!self.args.is_empty() || fs.directory_exists(&self.cwd)) {
            self.prepare("")?;
        }
        self.projects.symbols(&self.context, params)
    }

    fn request(&mut self, method: &str, params: &Value) -> Result<String, ServiceError> {
        let method: Method = serde_json::from_value(Value::String(method.into()))
            .map_err(|_| ServiceError::MethodNotFound(method.into()))?;
        if method.is_navigation() || matches!(method, Method::WorkspaceSymbol) {
            self.projects.refresh_queried(
                &self.cwd,
                &self.args,
                &self.parse_cache,
                &self.line_maps,
            )?;
        }
        if matches!(method, Method::WorkspaceSymbol) {
            return self.symbols(params);
        }
        if matches!(method, Method::CompletionResolve) {
            let path = requests::completion_file_name(params)?;
            let project = self.prepare(&path)?;
            let language = self.projects.get(&project);
            let _guard = language.enter_program();
            return dispatch(language, &self.context, method, params, std::iter::empty());
        }
        let file = document_name(params)?;
        let mut params = params.clone();
        let project = self.prepare(&file)?;
        let language = self.projects.get(&project);
        let _guard = language.enter_program();
        normalize_document(language, &self.line_maps, &file, &mut params)?;
        dispatch(
            language,
            &self.context,
            method,
            &params,
            self.projects.configured(),
        )
    }
}

pub fn receive(service: &mut Option<Service>, input: &[u8]) -> String {
    let result = serde_json::from_slice::<Value>(input)
        .map_err(|error| ServiceError::Parse(error.to_string()))
        .and_then(|request| command(service, &request));
    match result {
        Ok(result) => format!("{{\"result\":{result}}}"),
        Err(error) => error.response(),
    }
}

fn command(service: &mut Option<Service>, request: &Value) -> Result<String, ServiceError> {
    match request["action"].as_str() {
        Some("initialize") => {
            if service.is_some() {
                return Err("language service is already initialized".into());
            }
            *service = Some(Service::new(request)?);
            Ok("null".into())
        }
        Some("dispose") => {
            *service = None;
            Ok("null".into())
        }
        Some("invalidate") => {
            service
                .as_mut()
                .ok_or("language service is disposed")?
                .invalidate(request)?;
            Ok("null".into())
        }
        Some("request") => {
            let method = request["method"]
                .as_str()
                .ok_or("method must be a string")?;
            service
                .as_mut()
                .ok_or("language service is disposed")?
                .request(method, &request["params"])
        }
        _ => Err("unknown language service action".into()),
    }
}

fn build_language(
    cwd: &str,
    args: &[String],
    project: &Project,
    cache: &Rc<ParseCache>,
    line_maps: LineMaps,
) -> Result<ls::LanguageService, ServiceError> {
    let sys = new_os_system().map_err(|status| {
        ServiceError::Internal(format!("cannot initialize host: {}", status.code()))
    })?;
    let host =
        compiler::new_compiler_host(cwd, sys.fs(), &sys.default_library_path(), None, None, None);
    let host = Rc::new(crate::editor_host::EditorHost::new(host, cache.clone()));
    let config = match read_config(project, args, &host) {
        Ok(config) => config,
        Err(error) => {
            compiler::CompilerHost::release(&*host);
            ts_goport::ast::release_file_version_pins();
            return Err(error);
        }
    };
    let name = match project {
        Project::Explicit => cwd,
        Project::Config(path) | Project::Open(path) | Project::Inferred(path) => path,
    };
    let program = ls_program::new_program(
        ProgramOptions {
            host,
            config: Rc::new(config),
            use_source_of_project_reference: false,
            single_threaded: Tristate::True,
            typings_location: String::new(),
            project_name: name.into(),
            create_module_resolver: None,
            skip_module_resolution: false,
        },
        None,
    );
    let fs = program.host().fs();
    let lines_fs = fs.clone();
    let converters = lsconv::new_converters(lsproto::PositionEncodingKind::UTF16, move |name| {
        if let Some(lines) = line_maps.borrow().get(name).cloned() {
            return Some(lines);
        }
        let (text, found) = lines_fs.read_file(name);
        if !found {
            return None;
        }
        let lines = lsconv::compute_lsp_line_starts(&text);
        line_maps.borrow_mut().insert(name.into(), lines.clone());
        Some(lines)
    });
    let project_id = ls::autoimport::ProjectID(name.into());
    let host = Rc::new(LanguageHost {
        imports: requests::empty_imports(&project_id, fs.use_case_sensitive_file_names()),
        fs,
        converters,
        files: RefCell::default(),
    });
    Ok(ls::new_language_service(project_id, program, host, ""))
}

fn read_config(
    project: &Project,
    args: &[String],
    editor: &crate::editor_host::EditorHost,
) -> Result<ParsedCommandLine, ServiceError> {
    let reader = crate::editor_config::EditorConfig::new(editor);
    let (config, errors) = match project {
        Project::Explicit => reader.read_command_line(args),
        Project::Config(path) => reader.read_command_line(&["--project".into(), path.clone()]),
        Project::Inferred(directory) => reader.read_workspace(directory),
        Project::Open(file) => reader.read_command_line(&[
            "--allowJs".into(),
            "--noEmit".into(),
            "--jsx".into(),
            "preserve".into(),
            file.clone(),
        ]),
    };
    check_config(&errors)?;
    let config =
        config.ok_or_else(|| ServiceError::Internal("missing project configuration".into()))?;
    check_config(&config.get_config_file_parsing_diagnostics())?;
    Ok(config)
}

struct LanguageHost {
    imports: Rc<ls::autoimport::Registry>,
    fs: Rc<dyn Fs>,
    converters: Rc<lsconv::Converters>,
    files: RefCell<HashMap<String, (FileText, bool)>>,
}

impl ls::Host for LanguageHost {
    fn use_case_sensitive_file_names(&self) -> bool {
        self.fs.use_case_sensitive_file_names()
    }
    fn read_file(&self, path: &str) -> (FileText, bool) {
        if let Some(file) = self.files.borrow().get(path) {
            return file.clone();
        }
        let (text, found) = self.fs.read_file(path);
        let file = (FileText::Shared(Arc::from(text)), found);
        self.files.borrow_mut().insert(path.into(), file.clone());
        file
    }
    fn converters(&self) -> Rc<lsconv::Converters> {
        self.converters.clone()
    }
    fn get_preferences(&self, _: &str) -> lsutil::UserPreferences {
        self.imports.user_preferences.clone()
    }
    fn get_ecma_line_info(&self, _: &str) -> Option<Rc<sourcemap::lineinfo::ECMALineInfo>> {
        None
    }
    fn auto_import_registry(&self) -> Option<Rc<ls::autoimport::Registry>> {
        Some(self.imports.clone())
    }
    fn read_directory(
        &self,
        cwd: &str,
        path: &str,
        extensions: &[String],
        excludes: &[String],
        includes: &[String],
        depth: i32,
    ) -> Vec<String> {
        ts_goport::frontend::vfs::read_directory(
            &*self.fs, cwd, path, extensions, excludes, includes, depth,
        )
    }
    fn get_directories(&self, path: &str) -> Vec<String> {
        self.fs.get_accessible_entries(path).directories
    }
    fn directory_exists(&self, path: &str) -> bool {
        self.fs.directory_exists(path)
    }
    fn file_exists(&self, path: &str) -> bool {
        self.fs.file_exists(path)
    }
}

fn document_name(params: &Value) -> Result<String, ServiceError> {
    let uri = params
        .pointer("/textDocument/uri")
        .and_then(Value::as_str)
        .ok_or("textDocument.uri must be a file URI")?;
    let parsed = ts_goport::gostd::url::parse(uri).map_err(|error| error.error())?;
    if parsed.scheme != "file" || !parsed.path.starts_with('/') {
        return Err("textDocument.uri must be a file URI".into());
    }
    Ok(lsproto::DocumentUri(uri.into()).file_name())
}

fn normalize_document(
    language: &ls::LanguageService,
    line_maps: &LineMaps,
    file_name: &str,
    params: &mut Value,
) -> Result<(), ServiceError> {
    let (_, file) = language.try_get_program_and_file(file_name);
    if file.is_nil() {
        return Err(ServiceError::OutsideProject);
    }
    let text = source_file_text(file);
    let name = source_file_file_name(file);
    let lines = line_maps.borrow().get(name).cloned();
    let lines = lines.unwrap_or_else(|| {
        let lines = lsconv::compute_lsp_line_starts(&text);
        line_maps.borrow_mut().insert(name.into(), lines.clone());
        lines
    });
    if let Some(position) = params.get_mut("position") {
        normalize_position(&text, &lines, position)?;
    }
    if let Some(range) = params.get_mut("range") {
        normalize_range(&text, &lines, range)?;
    }
    let Some(diagnostics) = params
        .pointer_mut("/context/diagnostics")
        .and_then(Value::as_array_mut)
    else {
        return Ok(());
    };
    for diagnostic in diagnostics {
        if !diagnostic.is_object() {
            return Err("diagnostics must contain diagnostic objects".into());
        }
        let range = diagnostic
            .get_mut("range")
            .ok_or("diagnostic range is required")?;
        normalize_range(&text, &lines, range)?;
    }
    Ok(())
}

fn normalize_range(
    text: &str,
    lines: &lsconv::LSPLineMap,
    range: &mut Value,
) -> Result<(), ServiceError> {
    normalize_position(
        text,
        lines,
        range.get_mut("start").ok_or("range start is required")?,
    )?;
    normalize_position(
        text,
        lines,
        range.get_mut("end").ok_or("range end is required")?,
    )?;
    let start = (
        range["start"]["line"].as_u64(),
        range["start"]["character"].as_u64(),
    );
    let end = (
        range["end"]["line"].as_u64(),
        range["end"]["character"].as_u64(),
    );
    if start > end {
        return Err("range end must be at or after its start".into());
    }
    Ok(())
}

fn normalize_position(
    text: &str,
    lines: &lsconv::LSPLineMap,
    position: &mut Value,
) -> Result<(), ServiceError> {
    let line = position["line"]
        .as_u64()
        .ok_or("line must be a nonnegative integer")?;
    let character = position["character"]
        .as_u64()
        .ok_or("character must be a nonnegative integer")?;
    let index = usize::try_from(line).map_err(|error| error.to_string())?;
    let start = *lines
        .line_starts
        .get(index)
        .ok_or("line is outside the document")?;
    let start =
        usize::try_from(start).map_err(|error| ServiceError::Internal(error.to_string()))?;
    let end = lines
        .line_starts
        .get(index + 1)
        .copied()
        .map(usize::try_from)
        .transpose()
        .map_err(|error| ServiceError::Internal(error.to_string()))?
        .unwrap_or(text.len());
    let maximum = text[start..end]
        .trim_end_matches(['\r', '\n'])
        .encode_utf16()
        .count();
    let maximum =
        u64::try_from(maximum).map_err(|error| ServiceError::Internal(error.to_string()))?;
    position["character"] = Value::from(character.min(maximum));
    Ok(())
}
