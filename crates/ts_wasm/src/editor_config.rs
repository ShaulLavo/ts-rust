//! Workspace and explicit project selection for one editor program.

use std::rc::Rc;

use ts_goport::core::Diagnostic;
use ts_goport::diagnostics::Category;
use ts_goport::flags::ScriptKind;
use ts_goport::frontend::compiler::CompilerHost;
use ts_goport::frontend::parser::SourceFileParseOptions;
use ts_goport::frontend::tsoptions::{
    self, CompilerOptionsValue, ParseConfigHost, ParsedCommandLine, TsConfigSourceFile,
};
use ts_goport::frontend::tspath::{self, Path};
use ts_goport::frontend::vfs::Fs;
use ts_goport::prelude::IndexMap;

use crate::editor_host::EditorHost;

const TS_CONFIG: &str = "tsconfig.json";
const JS_CONFIG: &str = "jsconfig.json";

pub(crate) struct EditorConfig<'a>(&'a EditorHost);

impl<'a> EditorConfig<'a> {
    pub(crate) fn new(host: &'a EditorHost) -> Self {
        Self(host)
    }

    pub(crate) fn read_command_line(
        &self,
        args: &[String],
    ) -> (Option<ParsedCommandLine>, Vec<Diagnostic>) {
        if args.is_empty() {
            return self.read_workspace();
        }
        let mut parsed = tsoptions::parse_command_line(args, self);
        if parsed
            .errors
            .iter()
            .any(|error| error.category() == Category::Error)
        {
            return (None, parsed.errors);
        }
        let project = &parsed.compiler_options().project;
        if project.is_empty() {
            return (Some(parsed), Vec::new());
        }
        let mut path = tspath::get_normalized_absolute_path(project, &self.get_current_directory());
        if self.fs().directory_exists(&path) {
            path = tspath::combine_paths(&path, &[TS_CONFIG]);
        }
        // Go: execute/tsc.go:126 tscCompilation. Preserve explicit null
        // overrides when the command line and project options are merged.
        let mut raw = IndexMap::new();
        raw.insert(
            "compilerOptions".to_owned(),
            std::mem::take(&mut parsed.raw),
        );
        tsoptions::get_parsed_command_line_of_config_file(
            &path,
            Some(parsed.compiler_options()),
            Some(&raw),
            self,
            Some(&self.0.extended_configs),
        )
    }

    fn read_workspace(&self) -> (Option<ParsedCommandLine>, Vec<Diagnostic>) {
        let cwd = tspath::normalize_path(&self.get_current_directory());
        let fs = self.fs();
        // Go: project/configfileregistrybuilder.go:674 computeConfigFileName.
        // Start at the workspace directory for a service with no explicit roots.
        let (path, _) = tspath::for_each_ancestor_directory(&cwd, |directory| {
            let path = [TS_CONFIG, JS_CONFIG]
                .into_iter()
                .map(|name| tspath::combine_paths(directory, &[name]))
                .find(|path| fs.file_exists(path));
            let stop = path.is_some() || directory.ends_with("/node_modules");
            (path, stop)
        });
        if let Some(path) = path {
            return tsoptions::get_parsed_command_line_of_config_file(
                &path,
                None,
                None,
                self,
                Some(&self.0.extended_configs),
            );
        }
        // Let the compiler expand the default include and excludes on the
        // seeded tree, including JavaScript in a workspace without a config.
        let config = tsoptions::parse_json_config_file_content(
            &CompilerOptionsValue::Map(IndexMap::new()),
            self,
            &cwd,
            Some(&tsoptions::get_default_compiler_options(JS_CONFIG)),
            "",
            &[],
            None,
        );
        (Some(config), Vec::new())
    }

    // Go: compiler/host.go:110 GetResolvedProjectReference.
    pub(crate) fn read_reference(
        &self,
        file_name: &str,
        path: &Path,
    ) -> Option<Rc<ParsedCommandLine>> {
        tsoptions::get_parsed_command_line_of_config_file_path(
            file_name,
            path.clone(),
            None,
            None,
            self,
            Some(&self.0.extended_configs),
        )
        .0
        .map(Rc::new)
    }
}

impl ParseConfigHost for EditorConfig<'_> {
    fn fs(&self) -> Rc<dyn Fs> {
        self.0.fs()
    }

    fn get_current_directory(&self) -> String {
        self.0.get_current_directory()
    }

    fn is_content_mapper_package_allowed(&self, _package_directory: &str) -> bool {
        false
    }

    fn lease_config_source_file(
        &self,
        file_name: &str,
        path: &Path,
        text: &str,
    ) -> Option<TsConfigSourceFile> {
        let options = SourceFileParseOptions {
            file_name: file_name.into(),
            path: path.clone(),
            ..Default::default()
        };
        let file = self.0.acquire_parse(&options, text, ScriptKind::JSON);
        Some(TsConfigSourceFile {
            source_file: file.root,
            ..Default::default()
        })
    }
}
