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
import { ConsolePanel } from "./ConsolePanel";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const metadata = {
  items: [
    {
      id: "12345678-1234-4234-8234-123456789012",
      kind: "<img src=x onerror=alert(1)>",
      status: "pending",
      createdAt: "2026-11-29T00:00:00.000Z",
      payload: "PRIVATE-BODY",
    },
  ],
  nextCursor: null,
};
describe("read-only console controls", () => {
  it("does not fetch until explicitly clicked, with no action buttons", () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    render(<ConsolePanel getToken={async () => "jwt"} />);
    expect(request).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: /send|delete|approve|execute/i }),
    ).toBeNull();
  });
  it("renders data as text, excludes payload and clears when switching pages", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(metadata)));
    render(<ConsolePanel getToken={async () => "jwt"} />);
    fireEvent.click(screen.getByRole("button", { name: "approvals" }));
    fireEvent.click(screen.getByRole("button", { name: "Load records" }));
    await screen.findByText(metadata.items[0]!.kind);
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.textContent).not.toContain("PRIVATE");
    fireEvent.click(screen.getByRole("button", { name: "audit" }));
    expect(screen.queryByText(metadata.items[0]!.kind)).toBeNull();
  });
  it("aborts on unmount and ignores stale response on page switch", async () => {
    let finish!: (response: Response) => void;
    const request = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("fetch", request);
    const rendered = render(<ConsolePanel getToken={async () => "jwt"} />);
    fireEvent.click(screen.getByRole("button", { name: "approvals" }));
    fireEvent.click(screen.getByRole("button", { name: "Load records" }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const signal = request.mock.calls[0]![1].signal as AbortSignal;
    fireEvent.click(screen.getByRole("button", { name: "audit" }));
    expect(signal.aborted).toBe(true);
    await act(async () => finish(Response.json(metadata)));
    expect(screen.queryByText(metadata.items[0]!.kind)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load records" }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const second = request.mock.calls[1]![1].signal as AbortSignal;
    rendered.unmount();
    expect(second.aborted).toBe(true);
    await act(async () => finish(Response.json(metadata)));
  });
});
