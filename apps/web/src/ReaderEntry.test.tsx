import {renderToStaticMarkup} from "react-dom/server";
import {describe, expect, it} from "vitest";
import {discussionDeletionMessage, ReaderEntry} from "./ReaderEntry.js";

describe("Entries deletion controls", () => {
  it.each(["artifact", "highlight", "discussion"] as const)("shows a separate, named delete button for a %s", kind => {
    const markup = renderToStaticMarkup(<ReaderEntry label="Selected passage" kind={kind} active busy={false} sourceLabel="PDF" detail="Important" onOpen={() => {}} onDelete={() => {}}/>);
    expect(markup).toContain(`aria-label="Delete ${kind}: Selected passage"`);
    expect(markup).toContain('class="reader-entry-row active"');
    expect(markup).toContain("PDF");
    expect(markup.match(/<button/g)).toHaveLength(2);
    expect(markup.indexOf("</button>")).toBeLessThan(markup.indexOf('class="reader-entry-delete'));
    expect(markup).not.toContain("disabled");
  });
  it("disables deletion during a pending operation", () => {
    const markup = renderToStaticMarkup(<ReaderEntry label="An answer" kind="discussion" active={false} busy onOpen={() => {}} onDelete={() => {}}/>);
    expect(markup).toContain('class="reader-entry-delete danger-link" disabled=""');
  });
  it("makes the subtree and permanent-removal scope explicit before confirmation", () => {
    const message = discussionDeletionMessage("A question", {threadCount: 3, messageCount: 6});
    expect(message).toContain("2 nested follow-up discussions");
    expect(message).toContain("6 messages");
    expect(message).toContain("discussion notes");
    expect(message).toContain("article, highlights, artifacts, and other discussions remain");
    expect(message).toContain("cannot be undone");
  });
  it("handles an empty discussion and a single follow-up without misleading pluralization", () => {
    expect(discussionDeletionMessage("Empty", {threadCount: 1, messageCount: 0})).not.toContain("nested");
    expect(discussionDeletionMessage("Question", {threadCount: 2, messageCount: 1})).toContain("1 nested follow-up discussion?");
    expect(discussionDeletionMessage("Question", {threadCount: 2, messageCount: 1})).toContain("1 message and");
  });
});
