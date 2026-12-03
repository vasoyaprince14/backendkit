/** A single observation that supports a conclusion, so detection is explainable. */
export interface Evidence {
  /** The file or signal that was observed. */
  signal: string;
  /** What it implies. */
  implies: string;
  /** 0..1 — how strongly. A lockfile is stronger than a filename convention. */
  weight: number;
}

export interface DetectedProject {
  root: string;
  language: string | null;
  languageVersion?: string;
  framework: string | null;
  frameworkVersion?: string;
  packageManager: string | null;
  orm: string | null;
  database: string | null;
  /** Where application source lives, e.g. `src` for Nest, `app` for FastAPI. */
  srcDir: string;
  testDir: string;
  /** Resolved variables available to file-mapping templates. */
  variables: Record<string, string>;
  evidence: Evidence[];
  /** Populated when we are confident enough to proceed without asking. */
  confident: boolean;
}

export const UNKNOWN_PROJECT: Omit<DetectedProject, 'root'> = {
  language: null,
  framework: null,
  packageManager: null,
  orm: null,
  database: null,
  srcDir: 'src',
  testDir: 'test',
  variables: {},
  evidence: [],
  confident: false,
};
