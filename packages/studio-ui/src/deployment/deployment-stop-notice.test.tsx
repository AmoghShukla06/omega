// A stopped deployment, said where runs start (S6): the stop refusal is a definite "nothing ran" with the resume
// path and who can take it, and the chat and run composers carry the same stopped (or emergency) notice the Deploy
// panel's stop state drives. Static renders against the shared stop state; no server, browser or provider.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { Composer } from "../chat/Composer.js";
import { Composer as RunComposer } from "../input/Composer.js";
import { RunBar } from "../run/RunBar.js";
import { DeploymentStopNotice } from "./DeploymentStopNotice.js";
import { deploymentStopView, noteDeploymentStopRefusal, publishDeploymentStop } from "./stop-state.js";
import {
  deploymentRefusal, EMERGENCY_NOTICE, refusalWords, RESUME_DEV, RESUME_SERVED, STOP_REFUSED, STOP_REGRESSED, STOPPED_NOTICE, stopRefusalText
} from "./stop-words.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const stopped = new StudioClientError(503, "deployment_stopped", "This deployment is stopped; new work is refused until it is resumed");
const regressed = new StudioClientError(503, "deployment_stopped",
  "Deployment control row version regressed to 3 (highest observed version 7); work is refused pending a current read");

afterEach(() => { publishDeploymentStop({ mode: null, served: false }); vi.unstubAllGlobals(); });

describe("the stop refusal", () => {
  it("is read from the 503 deployment_stopped body only", () => {
    expect(deploymentRefusal(stopped)).toBe("stopped");
    expect(deploymentRefusal(regressed)).toBe("regressed");
    expect(deploymentRefusal(new StudioClientError(503, "unavailable", "busy"))).toBeUndefined();
    expect(deploymentRefusal(new StudioClientError(409, "deployment_stopped", "x"))).toBeUndefined();
    expect(deploymentRefusal(new Error("This deployment is stopped"))).toBeUndefined();
  });

  it("says plainly that the deployment is stopped and nothing ran, how to resume and who can, under omega serve", () => {
    const words = stopRefusalText("stopped", true);
    expect(words.startsWith(STOP_REFUSED)).toBe(true);
    expect(words).toContain(RESUME_SERVED);
    expect(RESUME_SERVED).toContain("Resume deployment");
    expect(RESUME_SERVED).toContain("Deploy panel");
    expect(RESUME_SERVED).toContain("POST /deployment/resume");
    expect(RESUME_SERVED).toContain("deployment:update");
    for (const unsure of ["may repeat work", "not confirmed", "until"]) expect(words).not.toContain(unsure);
  });

  it("names the omega dev resume request outside omega serve, and the regression its log entry", () => {
    expect(stopRefusalText("stopped", false)).toBe(`${STOP_REFUSED} ${RESUME_DEV}`);
    expect(stopRefusalText("regressed", true)).toBe(STOP_REGRESSED);
    expect(STOP_REGRESSED).toContain("studio_deployment_stop_backwards_version");
  });

  it("replaces the server's message in the chat and run problem line, and leaves any other refusal as the server said it", () => {
    expect(refusalWords(stopped, true)).toBe(stopRefusalText("stopped", true));
    expect(refusalWords(new StudioClientError(422, "invalid_input", "Invalid input"), true)).toBe("Invalid input");
  });

  it("marks the shared stop state stopped, so the notice shows before the next stop read", () => {
    noteDeploymentStopRefusal(true, "stopped");
    expect(deploymentStopView()).toEqual({ mode: "plain", served: true });
    publishDeploymentStop({ mode: "emergency" });
    noteDeploymentStopRefusal(true, "stopped");
    expect(deploymentStopView().mode).toBe("emergency");
  });
});

describe("the stopped notice where runs start", () => {
  it("shows nothing while the deployment runs or its state is unknown", () => {
    expect(renderToStaticMarkup(<DeploymentStopNotice />)).toBe("");
    publishDeploymentStop({ mode: "running", served: true });
    expect(renderToStaticMarkup(<DeploymentStopNotice />)).toBe("");
  });

  it("says stopped and emergency-stopped in words, with the resume path, as a status", () => {
    publishDeploymentStop({ mode: "plain", served: true });
    const plain = renderToStaticMarkup(<DeploymentStopNotice />);
    expect(plain).toContain('role="status"');
    expect(plain).toContain('data-mode="plain"');
    expect(text(plain)).toContain(STOPPED_NOTICE);
    expect(text(plain)).toContain(RESUME_SERVED);
    expect(plain).toContain("deployment-operations.md#what-studio-shows-while-a-deployment-is-stopped");
    publishDeploymentStop({ mode: "emergency", served: true });
    const emergency = renderToStaticMarkup(<DeploymentStopNotice />);
    expect(text(emergency)).toContain(EMERGENCY_NOTICE);
    expect(text(emergency)).not.toContain(STOPPED_NOTICE);
    expect(emergency).toContain('data-mode="emergency"');
  });

  it("is in the chat composer, above the message box", () => {
    publishDeploymentStop({ mode: "emergency", served: true });
    const html = renderToStaticMarkup(<Composer title="Support" answering={false} sending={false} problem={undefined}
      onSend={async () => true} onStop={() => undefined} />);
    expect(text(html)).toContain(EMERGENCY_NOTICE);
    expect(html.indexOf("deployment-stop-notice")).toBeLessThan(html.indexOf("chat-input"));
  });

  it("is in the run composer an agent's workspace sends from", () => {
    vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
    publishDeploymentStop({ mode: "plain", served: true });
    const html = renderToStaticMarkup(<RunComposer entryId="support" agent="Support" schema={null} lastInput={undefined} phase={{ kind: "idle" }}
      onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
    expect(text(html)).toContain(STOPPED_NOTICE);
    expect(text(html)).toContain(RESUME_SERVED);
  });
});

describe("the stop words say only what the server confirmed (fx8 lens findings)", () => {
  it("says an emergency stop requests cancellation of runs in progress, not that they are cancelled", () => {
    expect(EMERGENCY_NOTICE).not.toMatch(/are cancelled/u);
    expect(EMERGENCY_NOTICE).toContain("cancellation");
    expect(EMERGENCY_NOTICE).toContain("requested");
  });

  it("offers the Deploy panel's Resume deployment only without project authentication", () => {
    expect(RESUME_SERVED).toContain("Without project authentication");
    expect(RESUME_SERVED).toContain("Resume deployment in the Deploy panel");
    expect(RESUME_SERVED).toContain("With project authentication, Studio cannot resume it");
    expect(RESUME_SERVED).toContain("x-omega-platform-authorization");
    expect(RESUME_SERVED).not.toContain("({} when it reports none)");
  });

  it("names every omega dev key source", () => {
    expect(RESUME_DEV).toContain(".omega/studio.key");
    expect(RESUME_DEV).toContain("OMEGA_STUDIO_TOKEN");
  });

  it("shows a stop refusal in the run bar as the refusal, not after Something went wrong", () => {
    const refusal = stopRefusalText("stopped", true);
    const html = renderToStaticMarkup(<RunBar title="Probe" run={undefined} inputOpen={false} busy={false} reconnecting={false} problem={refusal}
      onOpenInput={() => undefined} onCancel={() => undefined} onContinue={() => undefined} onNewRun={() => undefined} />);
    expect(text(html)).toContain(STOP_REFUSED);
    expect(text(html)).not.toContain("Something went wrong");
  });
});
