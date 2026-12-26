// The instructions and skills of a project. Codex reads AGENTS.md and .agents/skills itself, in the environment of the
// session; the other skills are given to it one by one.
import { findSkills, leaseFiles } from '@flinbein/pappai-agent-kit/project';

export const createProject = ({open = leaseFiles} = {}) => ({
  /** What Codex is told at every loading. hidden: from prepare(). */
  config: ({project, skills}, hidden = []) => ({
    ...(project.instructions ? {project_doc_fallback_filenames: ['CLAUDE.md']} : {project_doc_max_bytes: 0}),
    ...(!project.skills && !skills.length ? {'skills.include_instructions': false} : {}),
    ...(hidden.length ? {'skills.config': hidden.map(path => ({path: `${path}/SKILL.md`, enabled: false}))} : {}),
  }),
  /** What is decided once, when the session is made. */
  async prepare({lease, settings, environment}) {
    const files = await open(lease);
    try {
      const {skills, hidden, warnings} = await findSkills(files, settings);
      const native = path => path.includes('/.agents/skills/');
      return {
        roots: skills.filter(s => !(s.project && native(s.path))).map(({path}, i) => ({id: `skill-${i + 1}`, location: {type: 'environment', environmentId: environment, path}})),
        hidden: hidden.filter(native), warnings,
      };
    } finally { files.close(); }
  },
});
