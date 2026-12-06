import { z } from 'zod';
import { loose } from './envelope.js';

export function versionEnvelopeSchema<T>(dataSchema: z.ZodType<T>) {
  return z
    .object({
      api: z.string().optional(),
      code: z.number(),
      message: z.string(),
      data: dataSchema.optional(),
      extra: z.string().optional(),
      timestamp: z.number().optional(),
    })
    .catchall(z.unknown());
}

export type VersionEnvelope<T> = {
  readonly api?: string | undefined;
  readonly code: number;
  readonly message: string;
  readonly data?: T | undefined;
  readonly extra?: string | undefined;
  readonly timestamp?: number | undefined;
};

export const PatchDataSchema = loose({
  status: z.number().optional(),
  pkgUrl: z.string().optional(),
  zoneId: z.number().optional(),
  buildPipe: z.number().optional(),
  jobName: z.string().optional(),
  version: z.string().optional(),
  waterMark: z.unknown().optional(),
  serverSlots: z.unknown().optional(),
  hotSlots: z.unknown().optional(),
  returnAll: z.number().optional(),
  isWhite: z.number().optional(),
  isForceHot: z.boolean().optional(),
});

export const GetCdnDataSchema = loose({
  cdn: z.string().optional(),
  cdnBak: z.array(z.string()).optional(),
});

export const AnnounceDataSchema = loose({
  infos: z.array(z.unknown()).optional(),
});

export const PatchEnvelopeSchema = versionEnvelopeSchema(PatchDataSchema);
export const GetCdnEnvelopeSchema = versionEnvelopeSchema(GetCdnDataSchema);
export const AnnounceEnvelopeSchema = versionEnvelopeSchema(AnnounceDataSchema);
export const PredownloadConfEnvelopeSchema = versionEnvelopeSchema(z.unknown());

export type PatchData = z.infer<typeof PatchDataSchema>;
export type GetCdnData = z.infer<typeof GetCdnDataSchema>;
export type AnnounceData = z.infer<typeof AnnounceDataSchema>;
export type PatchEnvelope = VersionEnvelope<PatchData>;
export type GetCdnEnvelope = VersionEnvelope<GetCdnData>;
export type AnnounceEnvelope = VersionEnvelope<AnnounceData>;
export type PredownloadConfEnvelope = VersionEnvelope<unknown>;
