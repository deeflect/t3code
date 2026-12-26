import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderUsageLimitsIngestion from "./ProviderUsageLimitsIngestion.ts";
import * as ProviderRegistryMock from "./testUtils/providerRegistryMock.ts";

describe("ProviderUsageLimitsIngestion", () => {
  it.effect("skips the polling interval when a turn hits its usage limit", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity");
      const refreshed = yield* Deferred.make<{ readonly fresh?: boolean } | undefined>();
      const registry = yield* ProviderRegistry.ProviderRegistry.pipe(
        Effect.provide(ProviderRegistryMock.layer()),
      );
      let subscribedReactor:
        | Parameters<Orchestrator.OrchestratorV2["Service"]["streamReactorEvents"]>[0]
        | undefined;
      yield* Layer.build(
        ProviderUsageLimitsIngestion.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                ...registry,
                refreshUsageLimits: (id, options) =>
                  Deferred.succeed(refreshed, id === instanceId ? options : undefined),
              }),
              Layer.succeed(Orchestrator.OrchestratorV2, {
                streamReactorEvents: (
                  reactor: Parameters<
                    Orchestrator.OrchestratorV2["Service"]["streamReactorEvents"]
                  >[0],
                ) => {
                  subscribedReactor = reactor;
                  return Stream.make({
                    type: "turn-item.updated",
                    providerInstanceId: instanceId,
                    payload: { type: "error", failure: { class: "usage_limit" } },
                  });
                },
              } as unknown as Orchestrator.OrchestratorV2["Service"]),
            ),
          ),
        ),
      );
      expect(yield* Deferred.await(refreshed)).toEqual({ fresh: true });
      expect(subscribedReactor).toBe("withTurnItems");
    }),
  );
});
