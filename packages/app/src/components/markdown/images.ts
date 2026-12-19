import { Image } from "react-native";
import { isWeb } from "@/constants/platform";
import { useMemo, useEffect, useId, useRef } from "react";
import { useFetchQueries } from "@/data/query";
import { createAssistantImageFileAcquisition } from "@/assistant-image/file-acquisition";
import {
  persistAttachmentFromBytes,
  resolveAttachmentPreviewUrl,
  releaseAttachmentPreviewUrl,
} from "@/attachments/service";
import { createAssistantImageAcquisitionCache } from "@/assistant-image/acquisition-cache";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { resolveAssistantImageSource } from "@/utils/assistant-image-source";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata } from "@/attachments/types";
import { resolveMarkdownPreviewImageSource } from "./image-source";
import {
  createMarkdownSourceStreamState,
  prepareMarkdownSource,
  type MarkdownSourceStreamState,
} from "./source";
import { decodeMarkdownImage, getMarkdownImageStatus } from "./image-decoding";

const urls = createAssistantImageAcquisitionCache<{ uri: string; attachment: AttachmentMetadata }>({
  capacity: 500,
  onRetain: ({ uri, attachment }) => {
    const release = retainAttachmentForGarbageCollection(attachment.id);
    return () => {
      release();
      void releaseAttachmentPreviewUrl({ attachment, url: uri });
    };
  },
});

const EMPTY_DISPLAY_URLS: (string | undefined)[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_RESOLVED: ReadonlyMap<string, string> = new Map();
const EMPTY_IMAGE_SOURCES: Record<string, string> = {};
interface RetainedImage {
  key: string;
  value: { attachment: AttachmentMetadata; uri: string };
}
const EMPTY_RETAINED_IMAGES: RetainedImage[] = [];

export interface MarkdownImageContext {
  client?: Pick<DaemonClient, "readFile"> | null;
  workspaceRoot?: string;
  serverId?: string;
  filePath?: string;
}

export function useMarkdownSource(
  text: string,
  context: MarkdownImageContext,
  links: { commandNames?: ReadonlySet<string>; forgeReferencePattern?: string } = {},
  streaming = false,
) {
  const occurrenceKey = useId();
  const { commandNames, forgeReferencePattern } = links;
  const streamStateRef = useRef<MarkdownSourceStreamState | null>(null);
  const prepared = useMemo(() => {
    if (streaming) streamStateRef.current ??= createMarkdownSourceStreamState();
    // Once a message has streamed, keep using its prepared segments after completion
    // instead of re-parsing the whole text in one long task.
    return prepareMarkdownSource(
      text,
      context.workspaceRoot,
      {
        supportsSvg: isWeb,
        commandNames,
        forgeReferencePattern,
      },
      streamStateRef.current ?? undefined,
    );
  }, [text, context.workspaceRoot, commandNames, forgeReferencePattern, streaming]);
  const imagePaths = prepared.images;
  const sources = useMemo(
    () => [...new Set(imagePaths.map((image) => image.source))],
    [imagePaths],
  );
  const imageClient = context.client;
  const imageServerId = context.serverId;
  const markdownPath = context.filePath ?? "";
  const workspaceRoot = context.workspaceRoot;
  const acquisitions = useMemo(
    () =>
      sources.map((source) => {
        const resolved = resolveMarkdownPreviewImageSource({
          source,
          markdownPath,
          workspaceRoot,
        });
        return createAssistantImageFileAcquisition({
          port: imageClient
            ? {
                readFile: (cwd, path) => imageClient.readFile(cwd, path),
                persist: persistAttachmentFromBytes,
              }
            : null,
          resolution: resolved
            ? resolveAssistantImageSource({ source: resolved, workspaceRoot })
            : null,
          serverId: imageServerId,
          occurrenceKey,
          unavailableMessage: "Image unavailable",
        });
      }),
    [imageClient, imageServerId, markdownPath, occurrenceKey, sources, workspaceRoot],
  );
  const hasImages = sources.length > 0;
  const acquisitionQueries = useMemo(
    () =>
      acquisitions.map((acquisition, index) => ({
        queryKey: ["markdownImage", acquisition?.key ?? sources[index]],
        enabled: acquisition !== null,
        immutableWhen: () => true,
        dataShape: "value" as const,
        gcTime: 0,
        queryFn: async () => {
          if (!acquisition) throw new Error("No image acquisition");
          return urls.acquire(acquisition.key, async () => {
            const attachment = await acquisition.locate();
            const uri = await resolveAttachmentPreviewUrl(attachment);
            return { attachment, uri };
          });
        },
      })),
    [acquisitions, sources],
  );
  const results = useFetchQueries(acquisitionQueries);
  const retainedImages = useMemo(() => {
    if (acquisitions.length === 0) return EMPTY_RETAINED_IMAGES;
    const retained: RetainedImage[] = [];
    results.forEach((result, index) => {
      const acquisition = acquisitions[index];
      if (!result.data || !acquisition) return;
      retained.push({ key: acquisition.key, value: result.data });
    });
    return retained;
  }, [acquisitions, results]);
  useEffect(() => {
    const releases = retainedImages.map(
      ({ key, value }) => urls.acquireRetained(key, async () => value).release,
    );
    return () => releases.forEach((release) => release());
  }, [retainedImages]);
  let resolved: ReadonlyMap<string, string> = EMPTY_RESOLVED;
  if (hasImages) {
    const map = new Map<string, string>();
    results.forEach((result, index) => {
      if (result.data) map.set(sources[index]!, result.data.uri);
    });
    resolved = map;
  }
  const displayUrls = hasImages
    ? sources.map(
        (source) =>
          resolved.get(source) ?? (/^(https?:|data:|blob:)/i.test(source) ? source : undefined),
      )
    : EMPTY_DISPLAY_URLS;
  const decodeQueries = useMemo(
    () =>
      displayUrls.map((uri, index) => ({
        queryKey: ["markdownImageDecode", occurrenceKey, uri ?? sources[index]],
        refetchOnReconnect: true,
        enabled: uri !== undefined,
        immutableWhen: () => true,
        dataShape: "value" as const,
        gcTime: 0,
        queryFn: () => {
          if (!uri) throw new Error("No image URL to decode");
          return decodeMarkdownImage(uri, Image.getSize);
        },
      })),
    [displayUrls, occurrenceKey, sources],
  );
  const decoded = useFetchQueries(decodeQueries);
  let unavailableImages: ReadonlySet<string> = EMPTY_STRING_SET;
  let pendingImages: ReadonlySet<string> = EMPTY_STRING_SET;
  if (hasImages) {
    const statuses = sources.map((_source, index) =>
      getMarkdownImageStatus({
        canAcquire: acquisitions[index] !== null,
        url: displayUrls[index],
        acquisitionFailed: results[index].isError,
        decodeFailed: decoded[index].isError,
        decoded: decoded[index].data === true,
      }),
    );
    unavailableImages = new Set(
      sources.filter((_source, index) => statuses[index] === "unavailable"),
    );
    pendingImages = new Set(sources.filter((_source, index) => statuses[index] === "pending"));
  }
  return {
    markdown: prepared.render(resolved, unavailableImages, pendingImages),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    imageSources: hasImages
      ? Object.fromEntries([...resolved].map(([source, url]) => [url, source]))
      : EMPTY_IMAGE_SOURCES,
  };
}
