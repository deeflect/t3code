import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const REFRESH_COOLDOWN_MS = 15_000;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const scope = yield* Effect.scope;
    const lastTriggeredMs = new Map<ProviderInstanceId, number>();

    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
        Effect.gen(function* () {
          if (
            event.type !== "turn-item.updated" ||
            event.payload.type !== "error" ||
            event.payload.failure.class !== "usage_limit" ||
            event.providerInstanceId === undefined
          ) {
            return;
          }
          const instanceId = event.providerInstanceId;
          const nowMs = yield* Clock.currentTimeMillis;
          const previousMs = lastTriggeredMs.get(instanceId);
          if (previousMs !== undefined && nowMs - previousMs < REFRESH_COOLDOWN_MS) {
            return;
          }
          lastTriggeredMs.set(instanceId, nowMs);
          // A plain refresh can reuse a read from before the limit hit; the cooldown bounds launches.
          yield* providers
            .refreshUsageLimits(instanceId, { fresh: true })
            .pipe(Effect.forkIn(scope));
        }),
      ),
    );
  }),
);
