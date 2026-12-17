import { readProjectFile } from "../tools/files.js";

/*
 * Framework-aware guidance for a small local model.
 * Rules are short on purpose: each line costs context on every request.
 */

export type Framework = "nestjs" | "react" | "nextjs";

const FRAMEWORK_RULES: Record<Framework, string[]> = {
  nestjs: [
    "NestJS: one folder per feature: src/<feature>/<feature>.module.ts, .controller.ts, .service.ts, dto/*.dto.ts.",
    "NestJS: services are @Injectable() and injected via constructor(private readonly xService: XService).",
    "NestJS: register new controllers/providers in the feature module and import the feature module in AppModule.",
    "NestJS: request bodies use DTO classes with class-validator decorators; use @Body(), @Param(), @Query().",
    "NestJS: throw built-in HTTP exceptions (NotFoundException, BadRequestException) instead of returning error objects.",
    "NestJS: controllers stay thin; business logic lives in services.",
  ],
  react: [
    "React: function components with hooks only; component names PascalCase in .tsx files.",
    "React: call hooks only at the top level; useEffect must return nothing or a cleanup function (use braces).",
    "React: never mutate state; use setState(prev => ...) for updates based on previous state.",
    "React: type props with a TypeScript type; lists need a stable key (not the array index when items reorder).",
    "React: derive values from props/state instead of copying them into extra state.",
  ],
  nextjs: [
    "Next.js: follow the existing router (app/ or pages/); server components by default in app/, add 'use client' only when needed.",
  ],
};

const DETECTORS: Array<[Framework, RegExp]> = [
  ["nestjs", /^@nestjs\/core$/],
  ["nextjs", /^next$/],
  ["react", /^react$/],
];

/** Detect frameworks from the root and nested (monorepo) package.json files. */
export async function detectFrameworks(
  projectFiles: string[]
): Promise<Framework[]> {
  const manifests = projectFiles
    .filter((file) => /(^|\/)package\.json$/.test(file))
    .filter((file) => file.split("/").length <= 3)
    .slice(0, 6);

  const found = new Set<Framework>();

  for (const manifest of manifests) {
    try {
      const pkg = JSON.parse(await readProjectFile(manifest)) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const names = Object.keys({
        ...pkg.dependencies,
        ...pkg.devDependencies,
      });
      for (const [framework, pattern] of DETECTORS) {
        if (names.some((name) => pattern.test(name))) {
          found.add(framework);
        }
      }
    } catch {
      // Unreadable or invalid manifest: skip it.
    }
  }

  return Array.from(found);
}

export function frameworkRules(
  frameworks: Framework[]
): string {
  return frameworks
    .flatMap((framework) => FRAMEWORK_RULES[framework])
    .map((rule) => `- ${rule}`)
    .join("\n");
}
