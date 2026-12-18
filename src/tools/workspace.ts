import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { resetProjectIndex } from "./code-intelligence.js";
import path from "node:path";
import os from "node:os";

/*
 * The workspace is the folder the IDE works in. Every tool resolves paths
 * against process.cwd(), so switching workspace is a chdir plus validation.
 */

const HOME = os.homedir();

export function getProjectRoot(): string {
  return process.cwd();
}

function assertAllowed(
  target: string
): void {
  const relativeToHome = path.relative(HOME, target);

  if (relativeToHome.startsWith("..") || path.isAbsolute(relativeToHome)) {
    throw new Error("Folder must be inside your home directory.");
  }
}

export async function setProjectRoot(
  folder: string,
  options: { create?: boolean } = {}
): Promise<string> {
  if (!folder || !folder.trim()) {
    throw new Error("Folder path is required.");
  }

  const expanded = folder.trim().startsWith("~")
    ? path.join(HOME, folder.trim().slice(1))
    : folder.trim();
  const target = path.resolve(expanded);

  assertAllowed(target);

  let info = await stat(target).catch(() => undefined);

  if (!info) {
    if (!options.create) {
      throw new Error(`Folder does not exist: ${target}`);
    }
    await mkdir(target, { recursive: true });
    info = await stat(target);
  }

  if (!info.isDirectory()) {
    throw new Error(`Not a folder: ${target}`);
  }

  process.chdir(target);
  // Cached symbol index belongs to the previous folder.
  resetProjectIndex();
  return target;
}

/** Create a sub-folder of the current workspace (for a new project). */
export async function createWorkspaceFolder(
  name: string
): Promise<string> {
  if (!name || !name.trim()) {
    throw new Error("Folder name is required.");
  }

  const requested = name.trim().startsWith("~")
    ? path.join(HOME, name.trim().slice(1))
    : name.trim();
  const target = path.resolve(getProjectRoot(), requested);
  assertAllowed(target);
  await mkdir(target, { recursive: true });
  return target;
}

export type ProjectTemplate = "empty" | "node-ts" | "react" | "nestjs";

function starterFiles(
  name: string
): Record<string, string> {
  return {
    "package.json": `${JSON.stringify({
      name,
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: {
        start: "tsx src/index.ts",
        check: "tsc --noEmit",
      },
      devDependencies: {
        tsx: "^4.23.15",
        typescript: "^5.9.3",
      },
    }, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["src"],
    }, null, 2)}\n`,
    "src/index.ts": `export function main(): void {\n  console.log("Hello from ${name}");\n}\n\nmain();\n`,
    ".gitignore": "node_modules\ndist\n",
    "README.md": [`# ${name}`, "", "Created with Local AI IDE.", "", "- npm install", "- npm start", ""].join("\n"),
  };
}

function reactFiles(
  name: string
): Record<string, string> {
  return {
    "package.json": `${JSON.stringify({
      name,
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: {
        dev: "vite",
        build: "vite build",
        check: "tsc --noEmit",
      },
      dependencies: {
        react: "^19.1.1",
        "react-dom": "^19.1.1",
      },
      devDependencies: {
        "@types/react": "^19.1.13",
        "@types/react-dom": "^19.1.9",
        "@vitejs/plugin-react": "^5.0.4",
        typescript: "^5.9.3",
        vite: "^7.1.7",
      },
    }, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "react-jsx",
        types: ["vite/client"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["src"],
    }, null, 2)}\n`,
    "vite.config.ts": `import react from "@vitejs/plugin-react";\nimport { defineConfig } from "vite";\n\nexport default defineConfig({ plugins: [react()] });\n`,
    "index.html": `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${name}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n`,
    "src/main.tsx": `import { StrictMode } from "react";\nimport { createRoot } from "react-dom/client";\nimport App from "./App";\n\ncreateRoot(document.getElementById("root")!).render(\n  <StrictMode>\n    <App />\n  </StrictMode>\n);\n`,
    "src/App.tsx": `import "./App.css";\n\nfunction App() {\n  return <h1>${name}</h1>;\n}\n\nexport default App;\n`,
    "src/App.css": `body {\n  margin: 2rem;\n  font-family: system-ui, sans-serif;\n}\n`,
    ".gitignore": "node_modules\ndist\n",
    "README.md": [`# ${name}`, "", "Created with Local AI IDE.", "", "- npm install", "- npm run dev", ""].join("\n"),
  };
}

function nestFiles(
  name: string
): Record<string, string> {
  return {
    "package.json": `${JSON.stringify({
      name,
      version: "0.1.0",
      private: true,
      scripts: {
        build: "nest build",
        start: "nest start",
        "start:dev": "nest start --watch",
        check: "tsc --noEmit",
      },
      dependencies: {
        "@nestjs/common": "^10.4.15",
        "@nestjs/core": "^10.4.15",
        "@nestjs/platform-express": "^10.4.15",
        "@nestjs/swagger": "^8.1.0",
        "class-transformer": "^0.5.1",
        "class-validator": "^0.14.1",
        "reflect-metadata": "^0.2.2",
        rxjs: "^7.8.1",
      },
      devDependencies: {
        "@nestjs/cli": "^10.4.9",
        "@types/express": "^5.0.0",
        "@types/node": "^22.10.2",
        "ts-node": "^10.9.2",
        typescript: "^5.7.2",
      },
    }, null, 2)}\n`,
    "tsconfig.json": `${JSON.stringify({
      compilerOptions: {
        module: "commonjs",
        target: "ES2021",
        moduleResolution: "node",
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        esModuleInterop: true,
        strict: true,
        strictPropertyInitialization: false,
        skipLibCheck: true,
        outDir: "./dist",
        baseUrl: "./",
      },
      include: ["src"],
    }, null, 2)}\n`,
    "nest-cli.json": `${JSON.stringify({
      $schema: "https://json.schemastore.org/nest-cli",
      collection: "@nestjs/schematics",
      sourceRoot: "src",
    }, null, 2)}\n`,
    "src/main.ts": [
      `import { ValidationPipe } from '@nestjs/common';`,
      `import { NestFactory } from '@nestjs/core';`,
      `import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';`,
      `import { AppModule } from './app.module';`,
      ``,
      `async function bootstrap(): Promise<void> {`,
      `  const app = await NestFactory.create(AppModule);`,
      `  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));`,
      ``,
      `  const config = new DocumentBuilder()`,
      `    .setTitle('${name}')`,
      `    .setDescription('CRUD API with Swagger')`,
      `    .setVersion('1.0')`,
      `    .build();`,
      `  SwaggerModule.setup('api', app, SwaggerModule.createDocument(app, config));`,
      ``,
      `  await app.listen(process.env.PORT ?? 3000);`,
      `}`,
      ``,
      `void bootstrap();`,
      ``,
    ].join("\n"),
    "src/app.module.ts": [
      `import { Module } from '@nestjs/common';`,
      `import { ItemsModule } from './items/items.module';`,
      ``,
      `@Module({`,
      `  imports: [ItemsModule],`,
      `})`,
      `export class AppModule {}`,
      ``,
    ].join("\n"),
    "src/items/items.module.ts": [
      `import { Module } from '@nestjs/common';`,
      `import { ItemsController } from './items.controller';`,
      `import { ItemsService } from './items.service';`,
      ``,
      `@Module({`,
      `  controllers: [ItemsController],`,
      `  providers: [ItemsService],`,
      `})`,
      `export class ItemsModule {}`,
      ``,
    ].join("\n"),
    "src/items/item.entity.ts": [
      `import { ApiProperty } from '@nestjs/swagger';`,
      ``,
      `export class Item {`,
      `  @ApiProperty({ example: 1 })`,
      `  id: number;`,
      ``,
      `  @ApiProperty({ example: 'Notebook' })`,
      `  name: string;`,
      ``,
      `  @ApiProperty({ example: 9.99 })`,
      `  price: number;`,
      `}`,
      ``,
    ].join("\n"),
    "src/items/dto/create-item.dto.ts": [
      `import { ApiProperty } from '@nestjs/swagger';`,
      `import { IsNumber, IsString, Min, MinLength } from 'class-validator';`,
      ``,
      `export class CreateItemDto {`,
      `  @ApiProperty({ example: 'Notebook' })`,
      `  @IsString()`,
      `  @MinLength(1)`,
      `  name: string;`,
      ``,
      `  @ApiProperty({ example: 9.99 })`,
      `  @IsNumber()`,
      `  @Min(0)`,
      `  price: number;`,
      `}`,
      ``,
    ].join("\n"),
    "src/items/dto/update-item.dto.ts": [
      `import { PartialType } from '@nestjs/swagger';`,
      `import { CreateItemDto } from './create-item.dto';`,
      ``,
      `export class UpdateItemDto extends PartialType(CreateItemDto) {}`,
      ``,
    ].join("\n"),
    "src/items/items.service.ts": [
      `import { Injectable, NotFoundException } from '@nestjs/common';`,
      `import { CreateItemDto } from './dto/create-item.dto';`,
      `import { UpdateItemDto } from './dto/update-item.dto';`,
      `import { Item } from './item.entity';`,
      ``,
      `@Injectable()`,
      `export class ItemsService {`,
      `  private readonly items: Item[] = [];`,
      `  private nextId = 1;`,
      ``,
      `  findAll(): Item[] {`,
      `    return this.items;`,
      `  }`,
      ``,
      `  findOne(id: number): Item {`,
      `    const item = this.items.find((entry) => entry.id === id);`,
      ``,
      `    if (!item) {`,
      `      throw new NotFoundException(\`Item ${"${id}"} not found\`);`,
      `    }`,
      ``,
      `    return item;`,
      `  }`,
      ``,
      `  create(dto: CreateItemDto): Item {`,
      `    const item: Item = { id: this.nextId++, ...dto };`,
      `    this.items.push(item);`,
      `    return item;`,
      `  }`,
      ``,
      `  update(id: number, dto: UpdateItemDto): Item {`,
      `    const item = this.findOne(id);`,
      `    Object.assign(item, dto);`,
      `    return item;`,
      `  }`,
      ``,
      `  remove(id: number): void {`,
      `    const index = this.items.findIndex((entry) => entry.id === id);`,
      ``,
      `    if (index === -1) {`,
      `      throw new NotFoundException(\`Item ${"${id}"} not found\`);`,
      `    }`,
      ``,
      `    this.items.splice(index, 1);`,
      `  }`,
      `}`,
      ``,
    ].join("\n"),
    "src/items/items.controller.ts": [
      `import {`,
      `  Body,`,
      `  Controller,`,
      `  Delete,`,
      `  Get,`,
      `  HttpCode,`,
      `  Param,`,
      `  ParseIntPipe,`,
      `  Patch,`,
      `  Post,`,
      `} from '@nestjs/common';`,
      `import { ApiOkResponse, ApiTags } from '@nestjs/swagger';`,
      `import { CreateItemDto } from './dto/create-item.dto';`,
      `import { UpdateItemDto } from './dto/update-item.dto';`,
      `import { Item } from './item.entity';`,
      `import { ItemsService } from './items.service';`,
      ``,
      `@ApiTags('items')`,
      `@Controller('items')`,
      `export class ItemsController {`,
      `  constructor(private readonly itemsService: ItemsService) {}`,
      ``,
      `  @Get()`,
      `  @ApiOkResponse({ type: Item, isArray: true })`,
      `  findAll(): Item[] {`,
      `    return this.itemsService.findAll();`,
      `  }`,
      ``,
      `  @Get(':id')`,
      `  @ApiOkResponse({ type: Item })`,
      `  findOne(@Param('id', ParseIntPipe) id: number): Item {`,
      `    return this.itemsService.findOne(id);`,
      `  }`,
      ``,
      `  @Post()`,
      `  @ApiOkResponse({ type: Item })`,
      `  create(@Body() dto: CreateItemDto): Item {`,
      `    return this.itemsService.create(dto);`,
      `  }`,
      ``,
      `  @Patch(':id')`,
      `  @ApiOkResponse({ type: Item })`,
      `  update(`,
      `    @Param('id', ParseIntPipe) id: number,`,
      `    @Body() dto: UpdateItemDto,`,
      `  ): Item {`,
      `    return this.itemsService.update(id, dto);`,
      `  }`,
      ``,
      `  @Delete(':id')`,
      `  @HttpCode(204)`,
      `  remove(@Param('id', ParseIntPipe) id: number): void {`,
      `    this.itemsService.remove(id);`,
      `  }`,
      `}`,
      ``,
    ].join("\n"),
    ".gitignore": "node_modules\ndist\n",
    "README.md": [
      `# ${name}`,
      ``,
      `NestJS + Swagger CRUD API, created with Local AI IDE.`,
      ``,
      `1. npm install`,
      `2. npm run start:dev`,
      `3. Swagger UI: http://localhost:3000/api  (PORT=3100 npm run start:dev if 3000 is taken)`,
      ``,
      `Endpoints: GET/POST /items, GET/PATCH/DELETE /items/:id`,
      ``,
    ].join("\n"),
  };
}

/**
 * Write starter files into a folder. Existing files are never overwritten,
 * so scaffolding an occupied folder cannot destroy work.
 */
export async function scaffoldProject(
  folder: string,
  template: ProjectTemplate
): Promise<string[]> {
  if (template === "empty") return [];

  const target = path.resolve(folder);
  assertAllowed(target);

  const existing = new Set(await readdir(target).catch(() => []));
  const created: string[] = [];

  const templates = { "node-ts": starterFiles, react: reactFiles, nestjs: nestFiles };
  const template_files = templates[template](path.basename(target));

  for (const [file, content] of Object.entries(template_files)) {
    const top = file.split("/")[0]!;
    if (existing.has(top)) continue;
    const absolute = path.join(target, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
    created.push(file);
  }

  return created;
}

/** True when the folder is an npm project whose dependencies are missing. */
export async function needsInstall(): Promise<boolean> {
  const root = getProjectRoot();
  const hasManifest = await stat(path.join(root, "package.json")).then(() => true).catch(() => false);
  if (!hasManifest) return false;
  return await stat(path.join(root, "node_modules")).then(() => false).catch(() => true);
}
