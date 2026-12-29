//! Expose the editor's active programs to the compiler's cross-project search.

use std::rc::Rc;

use ts_goport::frontend::{compiler, tspath};
use ts_goport::gostd::{Context, GoError};
use ts_goport::ls;
use ts_goport::lsp::lsproto::DocumentUri;
use ts_goport::prelude::FxHashSet;

struct Program(Rc<compiler::NewProgram>);

impl ls::Project for Program {
    fn id(&self) -> String {
        self.0.opts.project_name.clone()
    }

    fn get_program(&self) -> Option<Rc<compiler::NewProgram>> {
        Some(self.0.clone())
    }

    fn has_file(&self, file_name: &str) -> bool {
        self.0.get_source_file(file_name).is_some()
    }
}

pub(super) struct Navigation<'a> {
    file: String,
    projects: Vec<(Rc<dyn ls::Project>, &'a ls::LanguageService)>,
}

impl<'a> Navigation<'a> {
    pub(super) fn for_request(
        language: &'a ls::LanguageService,
        uri: &DocumentUri,
        active: impl IntoIterator<Item = &'a ls::LanguageService>,
    ) -> Option<Self> {
        let mut others = active
            .into_iter()
            .filter(|other| !Rc::ptr_eq(&other.program, &language.program))
            .peekable();
        others.peek()?;
        // The compiler compares project handles by identity. Keep one per program,
        // with the requesting service first, for the duration of this request.
        let projects = std::iter::once(language)
            .chain(others)
            .map(|service| {
                let project: Rc<dyn ls::Project> = Rc::new(Program(service.program.clone()));
                (project, service)
            })
            .collect();
        Some(Self {
            file: uri.file_name(),
            projects,
        })
    }

    fn containing(&self, file: &str) -> Vec<Rc<dyn ls::Project>> {
        self.projects
            .iter()
            .filter(|(project, _)| project.has_file(file))
            .map(|(project, _)| project.clone())
            .collect()
    }
}

impl ls::CrossProjectOrchestrator for Navigation<'_> {
    fn get_default_project(&self) -> Rc<dyn ls::Project> {
        self.projects[0].0.clone()
    }

    fn get_all_projects_for_initial_request(&self) -> Vec<Rc<dyn ls::Project>> {
        self.containing(&self.file)
    }

    fn get_language_service_for_project_with_file(
        &self,
        _: &Context,
        project: &Rc<dyn ls::Project>,
        uri: &DocumentUri,
    ) -> Option<ls::LanguageService> {
        let (_, language) = self.projects.iter().find(|(p, _)| Rc::ptr_eq(p, project))?;
        let file = uri.file_name();
        if !project.has_file(&file) {
            return None;
        }
        Some(ls::new_language_service(
            language.project_id.clone(),
            language.program.clone(),
            language.host.clone(),
            &file,
        ))
    }

    fn get_projects_for_file(
        &self,
        _: &Context,
        uri: &DocumentUri,
    ) -> Result<Vec<Rc<dyn ls::Project>>, GoError> {
        Ok(self.containing(&uri.file_name()))
    }

    fn get_projects_loading_project_tree(
        &self,
        _: &Context,
        _: &FxHashSet<tspath::Path>,
        yield_project: &mut dyn FnMut(Rc<dyn ls::Project>) -> bool,
    ) {
        // The editor owns project loading. The compiler filters these by definition.
        for (project, _) in &self.projects {
            if !yield_project(project.clone()) {
                break;
            }
        }
    }
}
