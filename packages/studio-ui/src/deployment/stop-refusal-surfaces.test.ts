// The other run starts a stopped deployment refuses (S6): rerun from here, a fork or rerun from a step, an edited
// fork, a failure card's retry, Try this call, a LangGraph chat send and edit and an interrupt decision say the same
// definite refusal as Home and the composers, with the resume path, not "Something went wrong" or the server's bare
// message. Pure functions; no server, browser or provider.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { editRefusal } from "../chat/bridge-edit.js";
import { rerunRefusal } from "../chat/bridge-rerun.js";
import { sendRefusal } from "../chat/bridge-send.js";
import { Composer } from "../chat/Composer.js";
import { refusalWords } from "../fork/fork-words.js";
import { stateEditRefusal } from "../fork/state-edit-fork.js";
import { notTakenWords } from "../interrupts/useDecide.js";
import { deploymentStopView, noteDeploymentStopRefusal, publishDeploymentStop, stopRefusalOf } from "./stop-state.js";
import { problemLine, RESUME_DEV, RESUME_SERVED, STOP_REFUSED, STOP_REGRESSED, stopKindOf, stopRefusalText } from "./stop-words.js";

const STOP_MESSAGE = "This deployment is stopped; new work is refused until it is resumed";
const stopped = new StudioClientError(503, "deployment_stopped", STOP_MESSAGE);
const regressed = new StudioClientError(503, "deployment_stopped", "Deployment control row version regressed to 3 (highest observed version 7); work is refused pending a current read");

afterEach(() => { publishDeploymentStop({ mode: null, served: false }); });

describe("a stop refusal on the other run starts", () => {
  it("is noted in the shared stop state and worded for this server", () => {
    publishDeploymentStop({ served: true });
    expect(stopRefusalOf(stopped)).toBe(`${STOP_REFUSED} ${RESUME_SERVED}`);
    expect(deploymentStopView()).toEqual({ mode: "plain", served: true });
    expect(stopRefusalOf(new StudioClientError(409, "invalid_request", "x"))).toBeUndefined();
    expect(stopRefusalOf(new Error("offline"))).toBeUndefined();
  });

  it("reads the control row regression from the message", () => {
    expect(stopKindOf(STOP_MESSAGE)).toBe("stopped");
    expect(stopKindOf("Deployment control row version regressed to 3 (highest observed version 7); work is refused pending a current read")).toBe("regressed");
  });

  it("is said by the fork and rerun previews instead of Something went wrong", () => {
    const words = refusalWords("deployment_stopped", STOP_MESSAGE, undefined).text;
    expect(words).toBe(stopRefusalText("stopped", false));
    expect(words).toContain(RESUME_DEV);
    expect(words).not.toContain("Something went wrong");
  });

  it("is said by rerun from here and the edited fork", () => {
    publishDeploymentStop({ served: true });
    expect(rerunRefusal(stopped)).toEqual({ text: `${STOP_REFUSED} ${RESUME_SERVED}`, drift: false });
    expect(stateEditRefusal(stopped)).toBe(`${STOP_REFUSED} ${RESUME_SERVED}`);
    expect(stateEditRefusal(regressed)).toBe(STOP_REGRESSED);
  });
});

describe("a stop refusal on the chat and decision paths (fx8 lens findings)", () => {
  it("is said by a LangGraph chat send and its Send edited, with the resume path, and noted", () => {
    publishDeploymentStop({ mode: "running", served: false });
    // A chat send's refusal is Chat's own definite line (useChat.ts); under omega dev the stopped notice above the message
    // box carries the resume path beside it (under omega serve, ChatStop's Resume deployment does).
    expect(sendRefusal(stopped, false)).toBe(STOP_REFUSED);
    expect(deploymentStopView().mode).toBe("plain");
    const composer = renderToStaticMarkup(createElement(Composer, {
      title: "Support", answering: false, sending: false, problem: STOP_REFUSED, onSend: async () => true, onStop: () => undefined
    }));
    expect(composer).toContain(RESUME_DEV);
    publishDeploymentStop({ mode: "running", served: true });
    expect(editRefusal(stopped)).toBe(`${STOP_REFUSED} ${RESUME_SERVED}`);
    expect(deploymentStopView().mode).toBe("plain");
    expect(sendRefusal(new StudioClientError(409, "invalid_run", "no"), false)).toBe("no");
  });

  it("is said by an interrupt decision instead of naming omega dev", () => {
    publishDeploymentStop({ served: true });
    expect(notTakenWords(stopped)).toBe(`${STOP_REFUSED} ${RESUME_SERVED}`);
    expect(notTakenWords(stopped)).not.toContain("omega dev did not take");
  });

  it("does not mark the deployment plainly stopped for a control row regression", () => {
    publishDeploymentStop({ mode: "running", served: true });
    expect(stopRefusalOf(regressed)).toBe(STOP_REGRESSED);
    expect(deploymentStopView().mode).toBe("running");
    noteDeploymentStopRefusal(true, "regressed");
    expect(deploymentStopView().mode).toBe("running");
    noteDeploymentStopRefusal(true, "stopped");
    expect(deploymentStopView().mode).toBe("plain");
  });

  it("is shown as the refusal it is, not after Something went wrong", () => {
    const refusal = stopRefusalText("stopped", true);
    expect(problemLine("Something went wrong", refusal)).toBe(refusal);
    expect(problemLine("The rerun did not start", STOP_REGRESSED)).toBe(STOP_REGRESSED);
    expect(problemLine("Something went wrong", "disk")).toBe("Something went wrong: disk");
  });
});
