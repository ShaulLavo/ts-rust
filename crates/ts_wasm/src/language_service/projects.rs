//! Document-based project selection for a single-threaded editor instance.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;

use ts_goport::frontend::{compiler, tspath, vfs::Fs};
use ts_goport::ls;
use ts_goport::program::ls_program;

use super::{LineMaps, ParseCache, ServiceError, build_language};
use crate::editor_config::config_for_directory;
use crate::host::HostFs;

#[derive(Clone, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum Project {
    Explicit,
    Config(String),
    Inferred(String),
    Open(String),
}

#[derive(Default)]
pub(super) struct Projects {
    by_directory: HashMap<String, Project>,
    live: BTreeMap<Project, ls::LanguageService>,
    previous: Vec<Rc<compiler::NewProgram>>,
    open: HashSet<String>,
    pending: BTreeSet<String>,
    symbol_files: BTreeSet<String>,
}

fn key(name: &str) -> String {
    tspath::get_canonical_file_name(name, HostFs::new().use_case_sensitive_file_names())
}

impl Projects {
    pub(super) fn set_open(&mut self, files: &[String]) {
        self.open = files.iter().map(|path| key(path)).collect();
    }

    pub(super) fn invalidate(&mut self) {
        self.by_directory.clear();
        let fs = HostFs::new();
        self.pending.retain(|path| fs.file_exists(path));
        self.pending
            .extend(self.live.keys().filter_map(|key| match key {
                Project::Config(path) => Some(path.clone()),
                _ => None,
            }));
        if self.live.is_empty() {
            return;
        }
        self.release_previous();
        // Keep shared parses alive until the next successful build acquires them.
        self.previous = std::mem::take(&mut self.live)
            .into_values()
            .map(|language| language.program.clone())
            .collect();
    }

    fn release_previous(&mut self) {
        for program in self.previous.drain(..) {
            ls_program::release_program(&program);
        }
    }

    fn select(&mut self, cwd: &str, file: &str, args: &[String]) -> Project {
        if !args.is_empty() {
            return Project::Explicit;
        }
        let directory = if file.is_empty() {
            tspath::normalize_path(cwd)
        } else {
            tspath::get_directory_path(file)
        };
        let name = key(&directory);
        if let Some(project) = self.by_directory.get(&name) {
            return project.clone();
        }
        let fs = HostFs::new();
        let options = tspath::ComparePathsOptions {
            use_case_sensitive_file_names: fs.use_case_sensitive_file_names(),
            ..Default::default()
        };
        let project = if let Some(path) = config_for_directory(&directory, &fs) {
            Project::Config(key(&path))
        } else if tspath::contains_path(cwd, &directory, &options) {
            Project::Inferred(cwd.into())
        } else {
            Project::Inferred("/".into())
        };
        self.by_directory.insert(name, project.clone());
        project
    }

    fn ensure(
        &mut self,
        project: &Project,
        cwd: &str,
        args: &[String],
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<(), ServiceError> {
        if !self.live.contains_key(project) {
            let language = build_language(cwd, args, project, cache, lines.clone())?;
            if let Project::Config(path) = project {
                self.pending.remove(path);
            }
            self.live.insert(project.clone(), language);
            self.release_previous();
        }
        Ok(())
    }

    pub(super) fn for_file(
        &mut self,
        file: &str,
        cwd: &str,
        args: &[String],
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<Project, ServiceError> {
        let mut project = self.select(cwd, file, args);
        self.ensure(&project, cwd, args, cache, lines)?;
        if !file.is_empty()
            && args.is_empty()
            && self.open.contains(&key(file))
            && self.live[&project]
                .try_get_program_and_file(file)
                .1
                .is_nil()
        {
            project = Project::Open(key(file));
            self.ensure(&project, cwd, args, cache, lines)?;
        }
        if !file.is_empty() && matches!(project, Project::Inferred(_) | Project::Open(_)) {
            self.symbol_files.insert(key(file));
        }
        Ok(project)
    }

    // Inferred programs have no stable config path. Re-select their sources
    // against the latest configs and open set when searching the workspace.
    pub(super) fn refresh_symbol_files(
        &mut self,
        cwd: &str,
        args: &[String],
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<(), ServiceError> {
        let fs = HostFs::new();
        self.symbol_files.retain(|file| fs.file_exists(file));
        for file in self.symbol_files.clone() {
            match self.for_file(&file, cwd, args, cache, lines) {
                Ok(Project::Inferred(_) | Project::Open(_))
                | Err(ServiceError::Configuration { .. }) => {}
                Ok(_) => {
                    self.symbol_files.remove(&file);
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub(super) fn get(&self, project: &Project) -> &ls::LanguageService {
        &self.live[project]
    }

    pub(super) fn configured(&self) -> impl Iterator<Item = &ls::LanguageService> {
        self.live
            .iter()
            .filter_map(|(key, language)| matches!(key, Project::Config(_)).then_some(language))
    }

    // An edit invalidates the programs, but a caller's project remains loaded
    // for navigation. Rebuild it only on a request that searches across files.
    pub(super) fn refresh_queried(
        &mut self,
        cwd: &str,
        args: &[String],
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<(), ServiceError> {
        let fs = HostFs::new();
        for path in std::mem::take(&mut self.pending) {
            if !fs.file_exists(&path) {
                continue;
            }
            let project = Project::Config(path.clone());
            match self.ensure(&project, cwd, args, cache, lines) {
                Ok(()) => {}
                // Keep a broken sibling eligible for recovery. Its own requests
                // still receive the configuration diagnostics from for_file.
                Err(ServiceError::Configuration { .. }) => {
                    self.pending.insert(path);
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub(super) fn symbols(
        &self,
        ctx: &ts_goport::gostd::Context,
        params: &serde_json::Value,
    ) -> Result<String, ServiceError> {
        let Some(language) = self.live.values().next() else {
            return Ok("[]".into());
        };
        let programs: Vec<_> = self.live.values().map(|ls| ls.program.clone()).collect();
        let _guard = language.enter_program();
        super::requests::workspace_symbols(language, ctx, params, &programs)
    }

    pub(super) fn is_empty(&self) -> bool {
        self.live.is_empty()
    }
}

impl Drop for Projects {
    fn drop(&mut self) {
        self.invalidate();
        self.release_previous();
    }
}
