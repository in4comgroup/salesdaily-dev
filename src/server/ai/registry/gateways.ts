import "server-only"

import { asc, eq } from "drizzle-orm"
import { db } from "@/db/drizzle"
import { aiGateway } from "@/db/schema"
import { invalidateAiRegistryCache } from "@/server/ai/registry/assignments"

export type AiGatewayAction = "set_default" | "enable" | "disable"

export class GatewayUpdateError extends Error {}

export async function updateAiGateway(gatewayId: string, action: AiGatewayAction) {
  await db.transaction(async (tx) => {
    // Serialize settings changes before updating the partial unique index.
    const gateways = await tx.select({
      id: aiGateway.id,
      isEnabled: aiGateway.isEnabled,
      isDefault: aiGateway.isDefault,
    }).from(aiGateway).orderBy(asc(aiGateway.id)).for("update")

    const gateway = gateways.find((row) => row.id === gatewayId)
    if (!gateway) throw new GatewayUpdateError("Шлюз не найден")

    if (action === "set_default") {
      if (!gateway.isEnabled) throw new GatewayUpdateError("Сначала включите шлюз")
      if (gateway.isDefault) return
      await tx.update(aiGateway).set({ isDefault: false }).where(eq(aiGateway.isDefault, true))
      await tx.update(aiGateway).set({ isDefault: true }).where(eq(aiGateway.id, gatewayId))
      return
    }

    if (
      action === "disable" &&
      (gateway.isDefault || !gateways.some((row) => row.id !== gatewayId && row.isEnabled))
    ) {
      throw new GatewayUpdateError("Сначала выберите другой шлюз по умолчанию")
    }
    await tx.update(aiGateway).set({ isEnabled: action === "enable" }).where(eq(aiGateway.id, gatewayId))
  })

  invalidateAiRegistryCache()
}
