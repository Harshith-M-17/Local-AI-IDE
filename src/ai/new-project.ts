/*
 * Recognises requests for a whole new project. Plain text rules, shared by the
 * agent, the main process and the interface (so no Node imports here).
 */

const BUILD_VERB =
  /\b(build|make|create|start|generate|develop|code|write|design|scaffold|set ?up|implement|need|want|give)\b/i;
const PROJECT_NOUN =
  /\b(app|apps|application|web ?app|web ?site|web ?page|site|page|game|project|api|backend|server|cli|script|program|calculator|clock|timer|stopwatch|dashboard|portfolio|blog|shop|store|quiz|tracker|converter|generator|to-?do)\b/i;
const QUESTION =
  /^\s*(what|why|how|who|when|where|which|explain|describe|tell|is|are|does|do|did|should)\b/i;

/** In an empty folder: does this ask for something to be built? */
export function wantsProject(request: string): boolean {
  return !QUESTION.test(request) &&
    (BUILD_VERB.test(request) || PROJECT_NOUN.test(request));
}

/** With a project open: does this explicitly ask for a separate, new one? */
export function wantsSeparateProject(request: string): boolean {
  return wantsProject(request) &&
    PROJECT_NOUN.test(request) &&
    /\b(from scratch|new project|new folder)\b/i.test(request);
}

const FILLER = new Set(
  ("a an the me my i we us please can could you for to of in on with using and from scratch new simple basic small nice " +
    "good beautiful modern full complete working build make create start generate develop code write design scaffold " +
    "setup set up implement need want give that which it is some project html css js javascript typescript").split(" ")
);

/** "Create a todo app with dark mode" → "todo-app-dark". */
export function projectFolderName(request: string): string {
  const words = request
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !FILLER.has(word))
    .slice(0, 3);
  return words.join("-").slice(0, 40) || "my-project";
}
