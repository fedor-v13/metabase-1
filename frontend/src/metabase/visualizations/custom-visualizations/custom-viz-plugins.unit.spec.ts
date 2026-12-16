import { api } from "metabase/api/client";
import visualizations from "metabase/visualizations";
import type { CustomVizPluginRuntime } from "metabase-types/api";

import {
  getCustomVizPluginStateVersion,
  loadCustomVizPlugin,
  subscribeToCustomVizPluginState,
  unregisterCustomVizDisplay,
} from "./custom-viz-plugins";
import { createPluginSandbox } from "./sandbox";

jest.mock("metabase/api/client", () => ({
  api: { fetch: jest.fn() },
}));

jest.mock("./sandbox", () => ({
  createPluginSandbox: jest.fn(),
}));

const fetchMock = api.fetch as jest.Mock;
const createSandboxMock = createPluginSandbox as jest.Mock;

type Deferred = { resolve: () => void; promise: Promise<void> };

function deferred(): Deferred {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

const factory = () => ({ mount: () => () => {} });

function bundleResponse(ok = true) {
  return { ok, status: ok ? 200 : 500, text: async () => "bundle" };
}

let nextId = 1000;

function makePlugin(
  overrides: Partial<CustomVizPluginRuntime> = {},
): CustomVizPluginRuntime {
  const id = nextId++;
  return {
    id,
    identifier: `test-plugin-${id}`,
    display_name: `Test plugin ${id}`,
    bundle_url: `/api/ee/custom-viz-plugin/${id}/bundle`,
    bundle_hash: `hash-${id}`,
    icon: null,
    ...overrides,
  } as CustomVizPluginRuntime;
}

describe("loadCustomVizPlugin", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    createSandboxMock.mockReset();
    createSandboxMock.mockResolvedValue({ evaluate: () => factory });
  });

  it("shares one load between cards that ask for the same plugin at once", async () => {
    const plugin = makePlugin();
    const gate = deferred();
    fetchMock.mockImplementation(async () => {
      await gate.promise;
      return bundleResponse();
    });

    const loads = [1, 2, 3].map(() =>
      loadCustomVizPlugin(plugin, { sandboxMode: "blank" }),
    );
    gate.resolve();
    const identifiers = await Promise.all(loads);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createSandboxMock).toHaveBeenCalledTimes(1);
    expect(identifiers).toEqual([
      `custom:${plugin.identifier}`,
      `custom:${plugin.identifier}`,
      `custom:${plugin.identifier}`,
    ]);
    expect(visualizations.has(`custom:${plugin.identifier}`)).toBe(true);
  });

  it("doesn't load a registered plugin again", async () => {
    const plugin = makePlugin();
    fetchMock.mockResolvedValue(bundleResponse());

    await loadCustomVizPlugin(plugin, { sandboxMode: "blank" });
    await loadCustomVizPlugin(plugin, { sandboxMode: "blank" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lets the browser cache a hashed bundle", async () => {
    const plugin = makePlugin();
    fetchMock.mockResolvedValue(bundleResponse());

    await loadCustomVizPlugin(plugin, { sandboxMode: "blank" });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        cache: "default",
        params: { v: plugin.bundle_hash },
      }),
    );
  });

  it("keeps a cache-busting reload out of the browser cache and unshared", async () => {
    const plugin = makePlugin();
    fetchMock.mockResolvedValue(bundleResponse());

    await Promise.all([
      loadCustomVizPlugin(plugin, { cacheBustSuffix: "?t=1" }),
      loadCustomVizPlugin(plugin, { cacheBustSuffix: "?t=2" }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("tells subscribers when a plugin is registered", async () => {
    const plugin = makePlugin();
    const gate = deferred();
    fetchMock.mockImplementation(async () => {
      await gate.promise;
      return bundleResponse();
    });
    const listener = jest.fn();
    const unsubscribe = subscribeToCustomVizPluginState(listener);
    const before = getCustomVizPluginStateVersion();

    const load = loadCustomVizPlugin(plugin, { sandboxMode: "blank" });
    expect(listener).not.toHaveBeenCalled();
    gate.resolve();
    await load;

    expect(listener).toHaveBeenCalled();
    expect(getCustomVizPluginStateVersion()).toBeGreaterThan(before);
    unsubscribe();
  });

  it("tells subscribers when a plugin fails, once for all the cards waiting", async () => {
    const plugin = makePlugin();
    fetchMock.mockResolvedValue(bundleResponse(false));
    const listener = jest.fn();
    const unsubscribe = subscribeToCustomVizPluginState(listener);
    const onInfo = jest.fn();
    jest.spyOn(console, "error").mockImplementation(() => {});

    const results = await Promise.all([
      loadCustomVizPlugin(plugin, { sandboxMode: "blank", onInfo }),
      loadCustomVizPlugin(plugin, { sandboxMode: "blank", onInfo }),
    ]);

    expect(results).toEqual([null, null]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onInfo).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    jest.restoreAllMocks();
  });

  it("starts a fresh load after the plugin was dropped", async () => {
    const plugin = makePlugin();
    fetchMock.mockResolvedValue(bundleResponse());

    await loadCustomVizPlugin(plugin, { sandboxMode: "blank" });
    unregisterCustomVizDisplay(`custom:${plugin.identifier}`);
    await loadCustomVizPlugin(plugin, { sandboxMode: "blank" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
