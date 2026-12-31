//! Formatting of a file that starts with U+FEFF.

use std::sync::Arc;

use ts_goport::ast::{
    FileText, SourceFile, TextRange, enter_freeable_parse, release_file_version_pins,
};
use ts_goport::frontend::core_textchange::TextChange;
use ts_goport::frontend::parser::parse_source_file;
use ts_goport::ls::{self, lsconv};
use ts_goport::lsp::lsproto;

const MARK: char = '\u{feff}';
const MARK_BYTES: i32 = 3;

/// A file parsed again without its leading U+FEFF. The formatter counts the
/// mark as a column of indentation, so it gets this copy. Every offset in the
/// copy is `MARK_BYTES` less than in the client's text.
pub(super) struct Unmarked<'a> {
    language: &'a ls::LanguageService,
    marked: Arc<SourceFile>,
    pub(super) file: Arc<SourceFile>,
}

/// The thread pins each parse that it reads until the next pin release. No
/// program release follows a formatting request, so the copy releases its own.
impl Drop for Unmarked<'_> {
    fn drop(&mut self) {
        release_file_version_pins();
    }
}

impl<'a> Unmarked<'a> {
    /// `None` when the file has no leading U+FEFF.
    pub(super) fn new(
        language: &'a ls::LanguageService,
        uri: &lsproto::DocumentUri,
    ) -> Option<Self> {
        let marked = language.get_program().get_source_file(&uri.file_name())?;
        let text = FileText::Shared(Arc::from(marked.text().strip_prefix(MARK)?));
        let _freeable = enter_freeable_parse();
        let file = parse_source_file(marked.parse_options(), text, marked.script_kind);
        Some(Self {
            language,
            marked,
            file,
        })
    }

    pub(super) fn range(&self, range: lsproto::Range) -> TextRange {
        let range =
            lsconv::from_lsp_range_to_original(&self.language.converters, &self.marked.root, range);
        TextRange::new(
            (range.pos() - MARK_BYTES).max(0),
            (range.end() - MARK_BYTES).max(0),
        )
    }

    pub(super) fn position(&self, position: lsproto::Position) -> i32 {
        self.range(lsproto::Range {
            start: position,
            end: position,
        })
        .pos()
    }

    pub(super) fn edits(&self, changes: Vec<TextChange>) -> lsproto::TextEditsOrNull {
        let edit = |change: TextChange| {
            let range = TextRange::new(change.pos() + MARK_BYTES, change.end() + MARK_BYTES);
            lsproto::TextEdit {
                range: self
                    .language
                    .converters
                    .to_lsp_range(&self.marked.root, range)
                    .0,
                new_text: change.new_text,
            }
        };
        lsproto::TextEditsOrNull {
            text_edits: Some(changes.into_iter().map(edit).collect()),
        }
    }
}
