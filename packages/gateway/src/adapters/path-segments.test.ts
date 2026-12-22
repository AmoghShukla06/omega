import { describe, expect, it } from "vitest";
import { createGmailAdapter } from "./gmail.js";
import { createTeamsAdapter } from "./teams.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so it is refused before any request.
const BAD = ["", ".", ".."];

function wire(answer: (url: URL) => unknown) {
  const sent: string[] = [];
  const fetch = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/token"))
      return Response.json({ access_token: "test-access", expires_in: 3600, token_type: "Bearer" });
    sent.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return Response.json(answer(url));
  };
  return { sent, fetch: fetch as typeof globalThis.fetch };
}

describe("ids in channel request paths", () => {
  type Teams = ReturnType<typeof createTeamsAdapter>;
  const ACTIVITY = "/teams/v3/conversations/id-1/activities/id-2";
  const TEAMS: ReadonlyArray<
    readonly [string, (teams: Teams, chat: string, activity: string) => Promise<unknown>, string]
  > = [
    ["send", (teams, chat, activity) => teams.send(chat, "text", activity), `POST ${ACTIVITY}`],
    ["sendCard", (teams, chat, activity) => teams.sendCard(chat, {}, activity), `POST ${ACTIVITY}`],
    [
      "updateCard",
      (teams, chat, activity) => teams.updateCard(chat, activity, {}),
      `PUT ${ACTIVITY}`,
    ],
    ["edit", (teams, chat, activity) => teams.edit(chat, activity, "text"), `PUT ${ACTIVITY}`],
    ["remove", (teams, chat, activity) => teams.remove(chat, activity), `DELETE ${ACTIVITY}`],
    [
      "streamActivity",
      (teams, chat) => teams.streamActivity(chat, {}),
      "POST /teams/v3/conversations/id-1/activities",
    ],
    [
      "showTyping",
      (teams, chat) => teams.showTyping(chat),
      "POST /teams/v3/conversations/id-1/activities",
    ],
  ];

  it.each(TEAMS)("Teams %s", async (_name, run, request) => {
    const { sent, fetch } = wire(() => ({ id: "sent-1" }));
    const teams = createTeamsAdapter({
      appId: "app",
      appPassword: "test-password",
      serviceUrl: "https://smba.trafficmanager.net/teams/",
      fetch,
    } as never);
    const answered = async (chat: string, activity: string) => {
      sent.length = 0;
      const result = await run(teams, chat, activity);
      return {
        sent: [...sent],
        ok: typeof result === "boolean" ? result : (result as { success: boolean }).success,
      };
    };
    expect(await answered("id-1", "id-2")).toEqual({ sent: [request], ok: true });
    expect((await answered("%2e%2e", "id-2")).sent).toEqual([
      request.replace("id-1", "%252e%252e"),
    ]);
    for (const bad of BAD) {
      expect(await answered(bad, "id-2"), JSON.stringify(bad)).toEqual({ sent: [], ok: false });
      if (request.endsWith("id-2"))
        expect(await answered("id-1", bad), JSON.stringify(bad)).toEqual({ sent: [], ok: false });
    }
  });

  it("Gmail readHistory", async () => {
    const read = async (id: string) => {
      const { sent, fetch } = wire((url) =>
        url.pathname.endsWith("/history")
          ? { historyId: "102", history: [{ messagesAdded: [{ message: { id } }] }] }
          : { id, threadId: "t", labelIds: [], payload: { headers: [] } },
      );
      const gmail = createGmailAdapter({
        address: "agent@example.test",
        pushAudience: "https://deployment.example/push",
        pushServiceAccount: "push@example.test",
        clientId: "client",
        clientSecret: "test-secret",
        refreshToken: "test-refresh",
        fetch,
      } as never);
      const failed = await gmail.readHistory("100").then(
        () => false,
        () => true,
      );
      return { failed, messages: sent.filter((request) => !request.endsWith("/history")) };
    };
    expect(await read("m1")).toEqual({
      failed: false,
      messages: ["GET /gmail/v1/users/me/messages/m1"],
    });
    for (const bad of [".", ".."])
      expect(await read(bad), bad).toEqual({ failed: true, messages: [] });
  });
});
