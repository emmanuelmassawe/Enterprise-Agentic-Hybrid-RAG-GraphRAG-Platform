// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

const session = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: false,
  sessionId: undefined as string | undefined,
  getToken: vi.fn<() => Promise<string | null>>(),
  signOut: vi.fn(),
}));
vi.mock("@clerk/react", () => ({
  useAuth: () => session,
  useClerk: () => ({ signOut: session.signOut }),
  SignIn: () => <div>Clerk sign-in form</div>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  session.isSignedIn = false;
  session.sessionId = undefined;
});

describe("staging check controls", () => {
  it("shows login and blocks protected probes, with no automatic requests", () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    render(<App />);
    expect(screen.getByText("Clerk sign-in form")).toBeDefined();
    const buttons = screen.getAllByRole<HTMLButtonElement>("button", {
      name: "Run check",
    });
    expect(buttons.map((b) => b.disabled)).toEqual([false, true, true]);
    expect(fetcher).not.toHaveBeenCalled();
    expect(session.getToken).not.toHaveBeenCalled();
  });

  it("displays only fixed outcome, never token or ping tenant response", async () => {
    session.isSignedIn = true;
    session.sessionId = "session1";
    session.getToken.mockResolvedValue("private-jwt");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ pong: true, tenant: { private: "secret-tenant" } }),
        ),
    );
    render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: "Run check" })[1]!);
    await screen.findByText(/PASS: Authenticated gateway/);
    expect(document.body.textContent).not.toContain("private-jwt");
    expect(document.body.textContent).not.toContain("secret-tenant");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("does not display success for warmed false", async () => {
    session.isSignedIn = true;
    session.sessionId = "session1";
    session.getToken.mockResolvedValue("private-jwt");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ warmed: false })),
    );
    render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: "Run check" })[2]!);
    await screen.findByText(/NOT PASSED: HTTP 200 but warmed: false/);
  });

  it("cancels in-flight request and drops stale result on session change", async () => {
    session.isSignedIn = true;
    session.sessionId = "session1";
    session.getToken.mockResolvedValue("private-jwt");
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    const view = render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: "Run check" })[1]!);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    const requestSignal = fetcher.mock.calls[0]![1].signal as AbortSignal;
    session.isSignedIn = false;
    session.sessionId = undefined;
    view.rerender(<App />);
    expect(requestSignal.aborted).toBe(true);
    await act(async () => {
      resolve(Response.json({ pong: true }));
    });
    expect(screen.queryByText(/PASS: Authenticated gateway/)).toBeNull();
  });

  it("calls Clerk sign out, clears results and hides exceptions", async () => {
    session.isSignedIn = true;
    session.sessionId = "session1";
    session.signOut.mockRejectedValue(new Error("private-session-error"));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByText(/Sign-out did not complete/);
    expect(session.signOut).toHaveBeenCalledWith({ redirectUrl: "/" });
    expect(document.body.textContent).not.toContain("private-session-error");
  });
});
