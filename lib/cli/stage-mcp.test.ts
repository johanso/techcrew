import { describe, expect, it } from "vitest";

import { toolsFor, type ToolContext } from "@/lib/agent-tools";
import { mcpToolsFrom } from "@/lib/mcp-protocol";

// What a CLI agent sees over MCP is exactly toolsFor's set for its stage (plus its finish tool).
// The Developer's working copy: on the plan route the same tools act on it through callTool.
const git = { target: {}, cardKey: "ACM-1" } as unknown as NonNullable<ToolContext["git"]>;
const names = (stage: Parameters<typeof toolsFor>[0]["stage"]) => mcpToolsFrom(toolsFor({ stage, branch: "agent/acm-1-x", git }), 100_000).map((tool) => tool.name);

describe("MCP tool listing", () => {
  it("gives the Developer the write and merge tools", () => {
    const listed = names("development");
    expect(listed).toEqual(expect.arrayContaining(["read_file", "write_file", "replace_in_file", "merge_default_branch"]));
  });

  it("never gives a reviewer a write tool", () => {
    const listed = names("review");
    expect(listed).toEqual(expect.arrayContaining(["read_file", "get_diff", "get_checks"]));
    expect(listed).not.toContain("write_file");
  });

  it("gives the Analyst reads only", () => {
    expect(names("analysis")).toEqual(["list_files", "read_file", "search_code"]);
  });

  it("keeps each tool's schema and raises Claude Code's inline cap", () => {
    const [tool] = mcpToolsFrom([{ name: "submit_work", description: "Finish.", parameters: { type: "object", properties: { summary: { type: "string" } } } }], 100_000);
    expect(tool).toEqual({
      name: "submit_work",
      description: "Finish.",
      inputSchema: { type: "object", properties: { summary: { type: "string" } } },
      _meta: { "anthropic/maxResultSizeChars": 100_000 },
    });
  });
});
