//! Typed dispatch to the compiler's language service.

use std::rc::Rc;

use serde_json::Value;
use ts_goport::ast::source_file_text;
use ts_goport::frontend::json::{MarshalerTo, UnmarshalerFrom, json_marshal, json_unmarshal};
use ts_goport::frontend::{compiler, tspath};
use ts_goport::gostd::{Context, GoError};
use ts_goport::ls::{self, autoimport, lsutil};
use ts_goport::lsp::lsproto;
use ts_goport::options::Tristate;
use ts_goport::scanner_util::port_byte_offset;

use super::ServiceError;
use super::navigation::Navigation;
use super::unmarked::Unmarked;

#[derive(Clone, Copy, serde::Deserialize)]
pub(super) enum Method {
    #[serde(rename = "textDocument/hover")]
    Hover,
    #[serde(rename = "textDocument/completion")]
    Completion,
    #[serde(rename = "completionItem/resolve")]
    CompletionResolve,
    #[serde(rename = "textDocument/definition")]
    Definition,
    #[serde(rename = "textDocument/typeDefinition")]
    TypeDefinition,
    #[serde(rename = "textDocument/references")]
    References,
    #[serde(rename = "textDocument/prepareRename")]
    PrepareRename,
    #[serde(rename = "textDocument/rename")]
    Rename,
    #[serde(rename = "textDocument/implementation")]
    Implementation,
    #[serde(rename = "textDocument/documentHighlight")]
    DocumentHighlight,
    #[serde(rename = "textDocument/diagnostic")]
    Diagnostic,
    #[serde(rename = "textDocument/signatureHelp")]
    SignatureHelp,
    #[serde(rename = "textDocument/documentSymbol")]
    DocumentSymbol,
    #[serde(rename = "workspace/symbol")]
    WorkspaceSymbol,
    #[serde(rename = "textDocument/codeAction")]
    CodeAction,
    #[serde(rename = "textDocument/formatting")]
    Formatting,
    #[serde(rename = "textDocument/rangeFormatting")]
    RangeFormatting,
    #[serde(rename = "textDocument/onTypeFormatting")]
    OnTypeFormatting,
    #[serde(rename = "textDocument/semanticTokens/full")]
    SemanticTokensFull,
    #[serde(rename = "textDocument/semanticTokens/range")]
    SemanticTokensRange,
}

impl Method {
    pub(super) fn is_navigation(self) -> bool {
        matches!(self, Self::References | Self::Rename | Self::Implementation)
    }
}

pub(super) fn decode<T: UnmarshalerFrom + Default>(params: &Value) -> Result<T, ServiceError> {
    let mut result = T::default();
    json_unmarshal(params.to_string().as_bytes(), &mut result, &[])
        .map_err(|error| error.to_string())?;
    Ok(result)
}

fn encode<T: MarshalerTo>(result: Result<T, GoError>) -> Result<String, ServiceError> {
    let result = result.map_err(|error| ServiceError::Internal(error.error()))?;
    json_marshal(&result, &[]).map_err(|error| ServiceError::Internal(error.to_string()))
}

pub(super) fn empty_imports(
    project_id: &autoimport::ProjectID,
    case_sensitive: bool,
) -> Rc<autoimport::Registry> {
    let mut preferences = lsutil::new_default_user_preferences();
    preferences.include_completions_for_module_exports = Tristate::False;
    let mut registry = autoimport::new_registry(
        Rc::new(move |name| tspath::to_path(name, "", case_sensitive)),
        preferences,
    );
    let bucket = autoimport::RegistryBucket {
        index: Some(Rc::default()),
        ..Default::default()
    };
    registry
        .projects
        .insert(project_id.clone(), Rc::new(bucket));
    Rc::new(registry)
}

pub(super) fn completion_file_name(params: &Value) -> Result<String, ServiceError> {
    let data = &params["data"];
    if data.is_null() {
        return Err(ServiceError::Internal("completion item data is nil".into()));
    }
    let name = data["fileName"]
        .as_str()
        .ok_or("completion item data fileName must be a string")?;
    let name = lsproto::try_rooted_path_from_absolute(name).ok_or_else(|| {
        ServiceError::Internal("completion item data fileName must be absolute".into())
    })?;
    if tspath::is_dynamic_file_name(&name)
        && lsproto::try_dynamic_file_name_to_document_uri(&name).is_none()
    {
        return Err(ServiceError::Internal(
            "completion item data fileName must be a valid dynamic path".into(),
        ));
    }
    Ok(name)
}

fn resolve_completion(
    language: &ls::LanguageService,
    ctx: &Context,
    params: &Value,
) -> Result<String, ServiceError> {
    let item: lsproto::CompletionItem = decode(params)?;
    let name = completion_file_name(params)?;
    let data = item
        .data
        .as_ref()
        .ok_or("completion item data is required")?;
    if data.auto_import.is_some() {
        return Err("auto-import completion items are unavailable".into());
    }
    let (_, file) = language.try_get_program_and_file(&name);
    if !file.is_nil() {
        let file = ls::source_file_for_supplemental_file_index(file, data.supplemental_file_index);
        if !file.is_nil() {
            validate_completion_position(&source_file_text(file), data.position)?;
        }
    }
    let data = item.data.clone();
    encode(language.resolve_completion_item(ctx, item, data, &name))
}

fn validate_completion_position(text: &str, position: i32) -> Result<(), ServiceError> {
    let offset = usize::try_from(port_byte_offset(text, position))
        .map_err(|_| "completion item position must be nonnegative")?;
    if !text.is_char_boundary(offset) {
        return Err("completion item position is outside the text or inside a character".into());
    }
    Ok(())
}

fn prepare_rename(
    language: &ls::LanguageService,
    ctx: &Context,
    params: &lsproto::PrepareRenameParams,
) -> Result<String, ServiceError> {
    let info = language.get_rename_info(ctx, "", &params.text_document.uri, params.position);
    if !info.can_rename {
        return Err(ServiceError::RequestFailed(info.localized_error_message));
    }
    encode(Ok(lsproto::PrepareRenameResponse {
        prepare_rename_placeholder: Some(lsproto::PrepareRenamePlaceholder {
            range: info.trigger_span,
            placeholder: info.display_name,
        }),
        ..Default::default()
    }))
}

pub(super) fn workspace_symbols(
    language: &ls::LanguageService,
    ctx: &Context,
    params: &Value,
    programs: &[Rc<compiler::NewProgram>],
) -> Result<String, ServiceError> {
    let p: lsproto::WorkspaceSymbolParams = decode(params)?;
    encode(ls::provide_workspace_symbols(
        ctx,
        programs,
        &language.converters,
        &language.active_config,
        &p.query,
    ))
}

fn format_options(
    options: Option<&lsproto::FormattingOptions>,
) -> Result<&lsproto::FormattingOptions, ServiceError> {
    let options = options.ok_or("formatting options are required")?;
    if options.tab_size == 0 || i32::try_from(options.tab_size).is_err() {
        return Err("tabSize must be a positive signed integer".into());
    }
    Ok(options)
}

fn format_settings(
    language: &ls::LanguageService,
    options: &lsproto::FormattingOptions,
) -> lsutil::FormatCodeSettings {
    lsutil::from_ls_format_options(&language.format_options(), options)
}

fn format_document(
    language: &ls::LanguageService,
    ctx: &Context,
    params: &lsproto::DocumentFormattingParams,
) -> Result<String, ServiceError> {
    let options = format_options(params.options.as_ref())?;
    let uri = &params.text_document.uri;
    let Some(unmarked) = Unmarked::new(language, uri) else {
        return encode(language.provide_format_document(ctx, uri, options));
    };
    let settings = format_settings(language, options);
    let changes = language.get_formatting_edits_for_document(ctx, unmarked.file.root, &settings);
    encode(Ok(unmarked.edits(changes)))
}

fn format_range(
    language: &ls::LanguageService,
    ctx: &Context,
    params: &lsproto::DocumentRangeFormattingParams,
) -> Result<String, ServiceError> {
    let options = format_options(params.options.as_ref())?;
    let uri = &params.text_document.uri;
    let Some(unmarked) = Unmarked::new(language, uri) else {
        return encode(language.provide_format_document_range(ctx, uri, options, params.range));
    };
    let settings = format_settings(language, options);
    let range = unmarked.range(params.range);
    let changes =
        language.get_formatting_edits_for_range(ctx, unmarked.file.root, &settings, range);
    encode(Ok(unmarked.edits(changes)))
}

fn format_on_type(
    language: &ls::LanguageService,
    ctx: &Context,
    params: &lsproto::DocumentOnTypeFormattingParams,
) -> Result<String, ServiceError> {
    let options = format_options(params.options.as_ref())?;
    let uri = &params.text_document.uri;
    let Some(unmarked) = Unmarked::new(language, uri) else {
        return encode(language.provide_format_document_on_type(
            ctx,
            uri,
            options,
            params.position,
            &params.ch,
        ));
    };
    let settings = format_settings(language, options);
    let position = unmarked.position(params.position);
    let changes = language.get_formatting_edits_after_keystroke(
        ctx,
        unmarked.file.root,
        &settings,
        position,
        &params.ch,
    );
    encode(Ok(unmarked.edits(changes)))
}

pub(super) fn dispatch<'a>(
    language: &'a ls::LanguageService,
    ctx: &Context,
    method: Method,
    params: &Value,
    active: impl IntoIterator<Item = &'a ls::LanguageService>,
) -> Result<String, ServiceError> {
    macro_rules! call {
        ($params:ty, $function:ident) => {
            encode(language.$function(ctx, &decode::<$params>(params)?))
        };
    }
    macro_rules! navigate {
        ($params:ty, $function:ident) => {{
            let p: $params = decode(params)?;
            let navigation = Navigation::for_request(language, &p.text_document.uri, active);
            let orchestrator = navigation
                .as_ref()
                .map(|n| n as &dyn ls::CrossProjectOrchestrator);
            encode(language.$function(ctx, &p, orchestrator))
        }};
    }
    match method {
        Method::Hover => call!(lsproto::HoverParams, provide_hover),
        Method::Completion => {
            let p: lsproto::CompletionParams = decode(params)?;
            encode(language.provide_completion(
                ctx,
                &p.text_document.uri,
                p.position,
                p.context.as_ref(),
            ))
        }
        Method::CompletionResolve => resolve_completion(language, ctx, params),
        Method::Definition => {
            let p: lsproto::DefinitionParams = decode(params)?;
            encode(language.provide_definition(ctx, &p.text_document.uri, p.position))
        }
        Method::TypeDefinition => {
            let p: lsproto::TypeDefinitionParams = decode(params)?;
            encode(language.provide_type_definition(ctx, &p.text_document.uri, p.position))
        }
        Method::References => navigate!(lsproto::ReferenceParams, provide_references),
        Method::PrepareRename => prepare_rename(language, ctx, &decode(params)?),
        Method::Rename => navigate!(lsproto::RenameParams, provide_rename),
        Method::Implementation => {
            navigate!(lsproto::ImplementationParams, provide_implementations)
        }
        Method::DocumentHighlight => {
            let p: lsproto::DocumentHighlightParams = decode(params)?;
            encode(language.provide_document_highlights(ctx, &p.text_document.uri, p.position))
        }
        Method::Diagnostic => {
            let p: lsproto::DocumentDiagnosticParams = decode(params)?;
            encode(language.provide_diagnostics(ctx, &p.text_document.uri))
        }
        Method::SignatureHelp => {
            let p: lsproto::SignatureHelpParams = decode(params)?;
            encode(language.provide_signature_help(
                ctx,
                &p.text_document.uri,
                p.position,
                p.context.as_ref(),
            ))
        }
        Method::DocumentSymbol => {
            let p: lsproto::DocumentSymbolParams = decode(params)?;
            encode(language.provide_document_symbols(ctx, &p.text_document.uri))
        }
        Method::WorkspaceSymbol => workspace_symbols(
            language,
            ctx,
            params,
            std::slice::from_ref(&language.program),
        ),
        Method::CodeAction => call!(lsproto::CodeActionParams, provide_code_actions),
        Method::Formatting => format_document(language, ctx, &decode(params)?),
        Method::RangeFormatting => format_range(language, ctx, &decode(params)?),
        Method::OnTypeFormatting => format_on_type(language, ctx, &decode(params)?),
        Method::SemanticTokensFull => {
            let p: lsproto::SemanticTokensParams = decode(params)?;
            encode(language.provide_semantic_tokens(ctx, &p.text_document.uri))
        }
        Method::SemanticTokensRange => {
            let p: lsproto::SemanticTokensRangeParams = decode(params)?;
            encode(language.provide_semantic_tokens_range(ctx, &p.text_document.uri, p.range))
        }
    }
}
