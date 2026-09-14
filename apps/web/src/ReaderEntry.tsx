export function discussionDeletionMessage(
  label: string,
  preview: {threadCount: number; messageCount: number},
): string {
  const followUps = preview.threadCount - 1;
  const branch = followUps > 0
    ? ` and ${followUps} nested follow-up discussion${followUps === 1 ? "" : "s"}`
    : "";
  return `Delete “${label.slice(0, 180)}”${branch}? This permanently deletes ${preview.messageCount} message${preview.messageCount === 1 ? "" : "s"} and the discussion notes. The article, highlights, artifacts, and other discussions remain. This cannot be undone in the app.`;
}

export function ReaderEntry({
  label, kind, active, busy, sourceLabel, detail, onOpen, onDelete,
}: {
  label: string;
  kind: "artifact" | "highlight" | "discussion";
  active: boolean;
  busy: boolean;
  sourceLabel?: string | undefined;
  detail?: string | undefined;
  onOpen: () => void;
  onDelete: () => void;
}) {
  return <div className={`reader-entry-row${active ? " active" : ""}`}>
    <button type="button" className={`reader-entry-open${active ? " active" : ""}`} title={label} onClick={onOpen}>
      <span>{label}{sourceLabel && <small className="pdf-source-note">{sourceLabel}</small>}</span>
      {detail && <i>{detail}</i>}
    </button>
    <button type="button" className="reader-entry-delete danger-link" disabled={busy}
      aria-label={`Delete ${kind}: ${label}`} title={`Delete ${kind}`} onClick={onDelete}>
      Delete
    </button>
  </div>;
}
