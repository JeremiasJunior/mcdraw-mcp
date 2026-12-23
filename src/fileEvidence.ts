export type FileEvidence = { path: string; line?: number };

export const parseFileEvidence = (evidence: string): FileEvidence | undefined => {
  if (/^https?:\/\//.test(evidence)) {
    return undefined;
  }
  const match = /^(.+):(\d+)$/.exec(evidence);
  if (!match?.[1] || !match[2]) {
    return { path: evidence };
  }
  return { path: match[1], line: Number(match[2]) };
};
