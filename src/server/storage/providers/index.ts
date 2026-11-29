import "server-only"

import type { StorageProvider } from "@/server/storage/types"

const required = ["S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"] as const

export const s3Provider: StorageProvider = {
  key: "s3",
  label: "S3",

  resolveConfig(env) {
    const missing = required.filter((key) => !env[key])
    if (missing.length) return { missing }

    return {
      endpoint: env.S3_ENDPOINT!,
      bucket: env.S3_BUCKET!,
      region: env.S3_REGION || "us-east-1",
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID!,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      },
      forcePathStyle: true,
      clientOptions: {
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      },
    }
  },

  describe(config) {
    return { bucket: config.bucket, endpoint: new URL(config.endpoint!).host }
  },
}
