import "server-only"

import { constants, sign } from "node:crypto"
import { z } from "zod"
import type { NormalizedModel } from "@/server/ai/types"

const IAM_URL = "https://iam.api.cloud.yandex.net/iam/v1/tokens"
const SKU_URL = "https://billing.api.cloud.yandex.net/billing/v1/skus"
const nonempty = z.string().trim().min(1)
const authorizedKey = z.object({
  id: nonempty,
  service_account_id: nonempty,
  private_key: nonempty,
})
const meterSchema = z.object({
  id: nonempty,
  pricingUnit: nonempty,
  tokensPerUnit: z.number().int().positive(),
})
const skuMapping = z.object({ input: meterSchema, output: meterSchema, cacheRead: meterSchema })
const skuResponse = z.object({
  id: nonempty,
  pricingUnit: nonempty,
  pricingVersions: z.array(z.object({
    type: nonempty,
    effectiveTime: nonempty,
    pricingExpressions: z.array(z.object({
      rates: z.array(z.object({ currency: nonempty, startPricingQuantity: nonempty, unitPrice: nonempty })),
    })),
  })),
})

function readConfig<T>(schema: z.ZodType<T>, value: string | undefined, name: string): T {
  try {
    if (value) return schema.parse(JSON.parse(value))
  } catch {
    // Keep details from secret values out of sync errors.
  }
  throw new Error(`Invalid or missing ${name}`)
}

async function getIamToken(key: z.infer<typeof authorizedKey>, now: number): Promise<string> {
  const iat = Math.floor(now / 1000)
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "PS256", kid: key.id })).toString("base64url")
  const claims = Buffer.from(JSON.stringify({
    iss: key.service_account_id, aud: IAM_URL, iat, exp: iat + 300,
  })).toString("base64url")
  const payload = `${header}.${claims}`
  const signature = sign("sha256", Buffer.from(payload), {
    key: key.private_key.replace(/^PLEASE DO NOT REMOVE THIS LINE![^\n]*\n/, ""),
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString("base64url")
  const response = await fetch(IAM_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jwt: `${payload}.${signature}` }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  })
  if (!response.ok) throw new Error(`Yandex IAM token: HTTP ${response.status}`)
  return z.object({ iamToken: nonempty }).parse(await response.json()).iamToken
}

async function readMeterPrice(
  meter: z.infer<typeof meterSchema>,
  token: string,
  now: number,
) {
  const url = `${SKU_URL}/${encodeURIComponent(meter.id)}?currency=USD`
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  })
  if (!response.ok) throw new Error(`Yandex Billing SKU ${meter.id}: HTTP ${response.status}`)
  const sku = skuResponse.parse(await response.json())
  if (sku.id !== meter.id || sku.pricingUnit !== meter.pricingUnit) {
    throw new Error(`Yandex Billing SKU ${meter.id} returned an unexpected ID or pricing unit`)
  }
  const current = sku.pricingVersions
    .filter((version) => version.type === "STREET_PRICE" && Date.parse(version.effectiveTime) <= now)
    .sort((a, b) => Date.parse(b.effectiveTime) - Date.parse(a.effectiveTime))[0]
  const rates = current?.pricingExpressions.flatMap((expression) => expression.rates) ?? []
  const rate = rates[0]
  const unitPrice = Number(rate?.unitPrice)
  const usdPerMillion = unitPrice * 1_000_000 / meter.tokensPerUnit
  if (rates.length !== 1 || rate.currency !== "USD" || Number(rate.startPricingQuantity) !== 0 ||
      !Number.isFinite(usdPerMillion) || unitPrice < 0) {
    throw new Error(`Yandex Billing SKU ${meter.id} has no active flat USD price`)
  }
  return {
    ...meter,
    currency: rate.currency,
    unitPrice: rate.unitPrice,
    effectiveTime: current.effectiveTime,
    usdPerMillion,
  }
}

export async function listPro51Prices(): Promise<Partial<NormalizedModel>> {
  const keyName = "YANDEX_AI_BILLING_AUTHORIZED_KEY"
  const skuName = "YANDEX_AI_PRO_51_SKUS"
  if (!process.env[keyName] && !process.env[skuName]) return {}

  const key = readConfig(authorizedKey, process.env[keyName], keyName)
  const skus = readConfig(skuMapping, process.env[skuName], skuName)
  const now = Date.now()
  const token = await getIamToken(key, now)
  const [input, output, cacheRead] = await Promise.all([
    readMeterPrice(skus.input, token, now),
    readMeterPrice(skus.output, token, now),
    readMeterPrice(skus.cacheRead, token, now),
  ])
  return {
    costInput: input.usdPerMillion,
    costOutput: output.usdPerMillion,
    costCacheRead: cacheRead.usdPerMillion,
    costRaw: { source: "yandex-billing-sku", type: "STREET_PRICE", input, output, cacheRead },
  }
}
