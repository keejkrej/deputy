/** The Railway Docker build has no Eve sandbox. Local builds can still use Docker. */
export function textOnlyChat(env: Readonly<Record<string, string | undefined>>) {
  return Boolean(env.RAILWAY_SERVICE_ID || env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_PUBLIC_DOMAIN);
}

type Transfer = Pick<DataTransfer, "types"> & {
  files: { length: number };
  items: ArrayLike<{ kind: string }>;
};

/** Intercept files before the composer's drop/paste handlers. A mixed clipboard can still paste plain text. */
export function blockFileTransfer(event: {
  preventDefault(): void;
  stopPropagation(): void;
} & ({ clipboardData: Transfer } | { dataTransfer: Transfer })) {
  const paste = "clipboardData" in event;
  const data = paste ? event.clipboardData : event.dataTransfer;
  if (!data.types.includes("Files") && !data.files.length && !Array.from(data.items).some((item) => item.kind === "file")) {
    return false;
  }
  event.stopPropagation();
  if (!paste || !data.types.includes("text/plain")) event.preventDefault();
  return true;
}
