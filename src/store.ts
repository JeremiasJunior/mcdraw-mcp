import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  type DiagramRecord,
  originSchema,
  parseDiagram,
} from "./diagram/schema.ts";
import { type PlanRecord, parsePlan } from "./plan/schema.ts";

const recordShape = {
  project: z.string().min(1),
  root: z.string().min(1),
  updatedAt: z.string().min(1),
  origin: originSchema.optional(),
};

const diagramRecordSchema = z.object({ ...recordShape, diagram: z.unknown() });

const planRecordSchema = z.object({ ...recordShape, plan: z.unknown() });

export type Store = ReturnType<typeof createStore>;

export const projectIdFor = (root: string) =>
  basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "project";

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const readEntries = async (directory: string) => {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
};

const parseDiagramRecord = (text: string): DiagramRecord => {
  const record = diagramRecordSchema.parse(JSON.parse(text));
  return { ...record, diagram: parseDiagram(record.diagram) };
};

const parsePlanRecord = (text: string): PlanRecord => {
  const record = planRecordSchema.parse(JSON.parse(text));
  return { ...record, plan: parsePlan(record.plan) };
};

const createCollection = <Entry extends { project: string }>(
  directory: string,
  parse: (text: string) => Entry,
  nameOf: (entry: Entry) => string,
) => {
  const fileFor = (project: string, name: string) =>
    join(directory, project, `${name}.json`);

  const listProject = async (project: string) => {
    const records: Entry[] = [];
    const problems: string[] = [];
    const files = (await readEntries(join(directory, project)))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    for (const file of files) {
      const path = join(directory, project, file);
      try {
        records.push(parse(await readFile(path, "utf8")));
      } catch (error) {
        problems.push(
          `${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { records, problems };
  };

  return {
    save: async (record: Entry) => {
      const path = fileFor(record.project, nameOf(record));
      await mkdir(join(directory, record.project), { recursive: true });
      const temporaryPath = `${path}.${process.pid}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`);
      await rename(temporaryPath, path);
    },
    load: async (project: string, name: string) => {
      try {
        return parse(await readFile(fileFor(project, name), "utf8"));
      } catch (error) {
        if (isMissing(error)) {
          return undefined;
        }
        throw error;
      }
    },
    list: async (project?: string) => {
      const projects = project
        ? [project]
        : (await readEntries(directory))
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
      const results = await Promise.all(projects.sort().map(listProject));
      return {
        records: results.flatMap((result) => result.records),
        problems: results.flatMap((result) => result.problems),
      };
    },
  };
};

export const createStore = (home: string) => ({
  diagrams: createCollection(
    join(home, "diagrams"),
    parseDiagramRecord,
    (record) => record.diagram.name,
  ),
  plans: createCollection(
    join(home, "plans"),
    parsePlanRecord,
    (record) => record.plan.name,
  ),
});
