//! Document-based project selection for a single-threaded editor instance.

use std::collections::{BTreeMap, BTreeSet, HashMap};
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
    Open,
}

#[derive(Default)]
pub(super) struct Projects {
    by_directory: HashMap<String, Project>,
    live: BTreeMap<Project, ls::LanguageService>,
    previous: BTreeMap<Project, Rc<compiler::NewProgram>>,
    open: BTreeSet<String>,
    pending: BTreeSet<String>,
    inferred_files: BTreeSet<String>,
}

fn key(name: &str) -> String {
    tspath::get_canonical_file_name(name, HostFs::new().use_case_sensitive_file_names())
}

// Recover the file map's spelling for compiler inputs without following
// a link to a different file. Keep folded names for project lookups.
fn file_spelling(fs: &HostFs, file: String) -> String {
    if fs.use_case_sensitive_file_names() {
        return file;
    }
    let spelling = fs.realpath(&file);
    if key(&spelling) == file {
        return spelling;
    }
    file
}

// The compiler recognizes jsconfig.json defaults by the exact file name.
// Restore the directory spelling without changing that discovery name.
pub(super) fn config_path(path: &str) -> String {
    let spelling = file_spelling(&HostFs::new(), path.to_owned());
    if spelling == path {
        return spelling;
    }
    tspath::combine_paths(
        &tspath::get_directory_path(&spelling),
        &[tspath::get_base_file_name_from_normalized(path)],
    )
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
        // Keep at most one generation. Each sibling needs its own parses
        // until its replacement has acquired them.
        self.previous = std::mem::take(&mut self.live)
            .into_iter()
            .map(|(project, language)| (project, language.program.clone()))
            .collect();
    }

    fn release_previous(&mut self) {
        for program in std::mem::take(&mut self.previous).into_values() {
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
        if self.live.contains_key(project) {
            return Ok(());
        }
        let language = build_language(cwd, args, project, cache, lines.clone())?;
        if let Project::Config(path) = project {
            self.pending.remove(path);
        }
        self.live.insert(project.clone(), language);
        if let Some(program) = self.previous.remove(project) {
            ls_program::release_program(&program);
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
        if !file.is_empty() && args.is_empty() && self.open.contains(&key(file)) {
            let project = self.select_open(file, cwd, cache, lines)?;
            if project == Project::Open && !self.live.contains_key(&project) {
                self.load_open(cwd, cache, lines)?;
            }
            return Ok(project);
        }
        let project = self.select(cwd, file, args);
        self.ensure(&project, cwd, args, cache, lines)?;
        if !file.is_empty() && matches!(project, Project::Inferred(_)) {
            self.inferred_files.insert(key(file));
        }
        Ok(project)
    }

    fn select_open(
        &mut self,
        file: &str,
        cwd: &str,
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<Project, ServiceError> {
        let project = self.select(cwd, file, &[]);
        if !matches!(project, Project::Config(_)) {
            return Ok(Project::Open);
        }
        self.ensure(&project, cwd, &[], cache, lines)?;
        let (_, source) = self.live[&project].try_get_program_and_file(file);
        if source.is_nil() {
            return Ok(Project::Open);
        }
        Ok(project)
    }

    // Go: project/projectcollectionbuilder.go collectInferredProjectRoots.
    // Open files outside configured programs share globals and imports. Using
    // the workspace glob here would pull dormant callers into rename.
    fn load_open(
        &mut self,
        cwd: &str,
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<(), ServiceError> {
        let fs = HostFs::new();
        let mut args = vec![
            "--allowJs".into(),
            "--noEmit".into(),
            "--jsx".into(),
            "preserve".into(),
        ];
        for file in self.open.clone() {
            if !fs.file_exists(&file) {
                continue;
            }
            match self.select_open(&file, cwd, cache, lines) {
                Ok(Project::Open) => args.push(file_spelling(&fs, file)),
                Ok(_) | Err(ServiceError::Configuration { .. }) => (),
                Err(error) => return Err(error),
            }
        }
        self.ensure(&Project::Open, cwd, &args, cache, lines)
    }

    // A config edit can move an open caller between programs.
    // Symbol searches also revisit queried files without a stable config path.
    fn refresh_files(
        &mut self,
        include_inferred: bool,
        cwd: &str,
        args: &[String],
        cache: &Rc<ParseCache>,
        lines: &LineMaps,
    ) -> Result<(), ServiceError> {
        if !args.is_empty() {
            return Ok(());
        }
        let fs = HostFs::new();
        let mut files = self.open.clone();
        if include_inferred {
            files.extend(self.inferred_files.iter().cloned());
        }
        for file in files {
            if !fs.file_exists(&file) {
                self.inferred_files.remove(&file);
                continue;
            }
            match self.for_file(&file, cwd, args, cache, lines) {
                Ok(Project::Inferred(_)) | Err(ServiceError::Configuration { .. }) => continue,
                Ok(_) => (),
                Err(error) => return Err(error),
            }
            self.inferred_files.remove(&file);
        }
        Ok(())
    }

    pub(super) fn get(&self, project: &Project) -> &ls::LanguageService {
        &self.live[project]
    }

    pub(super) fn navigation_projects(&self) -> impl Iterator<Item = &ls::LanguageService> {
        self.live.iter().filter_map(|(key, language)| {
            matches!(key, Project::Config(_) | Project::Open).then_some(language)
        })
    }

    // An edit invalidates the programs, but a caller's project remains loaded
    // for navigation. Rebuild it only on a request that searches across files.
    pub(super) fn refresh_queried(
        &mut self,
        include_inferred: bool,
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
        self.refresh_files(include_inferred, cwd, args, cache, lines)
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

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::super::Service;
    use super::*;
    use ts_goport::ast::SourceFile;
    use ts_goport::project::parse_cache_key_for_file;

    fn source(service: &mut Service, path: &str) -> Arc<SourceFile> {
        let Ok(project) = service.prepare(path) else {
            panic!("cannot load {path}");
        };
        service
            .projects
            .get(&project)
            .program
            .get_source_file(path)
            .unwrap()
    }

    #[test]
    #[ignore = "the compiler test and service each install a process-wide filesystem"]
    fn rebuilding_one_project_preserves_sibling_parses() {
        let east = "/east/main.ts";
        let west = "/west/main.ts";
        let config = r#"{"compilerOptions":{"noLib":true,"types":[]},"files":["main.ts"]}"#;
        crate::host::test_host::set_files([
            ("/east/tsconfig.json".into(), config.into()),
            ("/west/tsconfig.json".into(), config.into()),
            (east.into(), "export const value = 1;".into()),
            (west.into(), "export const other = 2;".into()),
        ]);
        let Ok(mut service) = Service::new(&serde_json::json!({"args": []})) else {
            panic!("cannot start the language service");
        };
        let cache = service.parse_cache.clone();
        let old = parse_cache_key_for_file(&source(&mut service, east));
        let unchanged = source(&mut service, west);
        service.projects.invalidate();
        HostFs::new()
            .write_file(east, "export const value = 3;")
            .unwrap();
        source(&mut service, east);
        assert!(!cache.has(&old));
        assert!(Arc::ptr_eq(&unchanged, &source(&mut service, west)));

        service.projects.invalidate();
        source(&mut service, east);
        drop(service);
        assert!(cache.entries.borrow().is_empty());
        assert_eq!(ls_program::registered_programs(), 0);
    }
}
