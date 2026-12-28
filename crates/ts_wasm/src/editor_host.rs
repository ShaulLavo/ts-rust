//! One program's references into the service's native parse cache.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use ts_goport::ast::SourceFile;
use ts_goport::contentmapper::{Mapper, Project, SourceFiles};
use ts_goport::diagnostics::Message;
use ts_goport::execute::build::host::TscExtendedConfigCache;
use ts_goport::flags::ScriptKind;
use ts_goport::frontend::compiler::CompilerHost;
use ts_goport::frontend::parser::SourceFileParseOptions;
use ts_goport::frontend::tsoptions::ParsedCommandLine;
use ts_goport::frontend::tspath::Path;
use ts_goport::frontend::vfs::Fs;
use ts_goport::gostd::GoError;
use ts_goport::project::{self, ParseCache, ParseCacheKey};

use crate::editor_config::EditorConfig;

pub(crate) struct EditorHost {
    inner: Rc<dyn CompilerHost>,
    cache: Rc<ParseCache>,
    acquired: RefCell<Vec<ParseCacheKey>>,
    pub(crate) extended_configs: TscExtendedConfigCache,
}

impl EditorHost {
    pub(crate) fn new(inner: Rc<dyn CompilerHost>, cache: Rc<ParseCache>) -> Self {
        Self {
            inner,
            cache,
            acquired: RefCell::default(),
            extended_configs: TscExtendedConfigCache::default(),
        }
    }

    // Go: project/parsecache.go:74 NewParseCache. One count for every
    // acquisition, including files outside the program's source file list.
    pub(crate) fn acquire_parse(
        &self,
        options: &SourceFileParseOptions,
        text: &str,
        kind: ScriptKind,
    ) -> Arc<SourceFile> {
        let file = project::new_cached_file_handle(&options.file_name, text);
        let key = project::new_parse_cache_key(options, file.hash(), kind);
        let source = self.cache.acquire(key.clone(), file);
        self.acquired.borrow_mut().push(key);
        source
    }
}

impl CompilerHost for EditorHost {
    fn fs(&self) -> Rc<dyn Fs> {
        self.inner.fs()
    }

    fn default_library_path(&self) -> String {
        self.inner.default_library_path()
    }

    fn get_current_directory(&self) -> String {
        self.inner.get_current_directory()
    }

    fn trace(&self, message: &'static Message, args: Vec<String>) {
        self.inner.trace(message, args);
    }

    fn get_source_file(&self, options: &SourceFileParseOptions) -> Option<Arc<SourceFile>> {
        let (text, found) = self.fs().read_file(&options.file_name);
        found.then(|| self.acquire_parse(options, &text, ScriptKind::UNKNOWN))
    }

    fn get_content_mapped_source_files(
        &self,
        options: &SourceFileParseOptions,
        mapper: &Rc<Mapper>,
    ) -> Result<SourceFiles, GoError> {
        self.inner.get_content_mapped_source_files(options, mapper)
    }

    fn content_mapper_project(&self) -> Option<Rc<dyn Project>> {
        self.inner.content_mapper_project()
    }

    fn get_resolved_project_reference(
        &self,
        file_name: &str,
        path: &Path,
    ) -> Option<Rc<ParsedCommandLine>> {
        EditorConfig::new(self).read_reference(file_name, path)
    }

    fn prefetch_parses(&self) -> bool {
        false
    }

    fn release(&self) {
        self.extended_configs.reset();
        for key in self.acquired.take() {
            self.cache.deref(&key);
        }
        self.inner.release();
    }
}

impl Drop for EditorHost {
    fn drop(&mut self) {
        self.release();
    }
}
