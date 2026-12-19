import { memo, useMemo, useRef, useState } from "react";
import { EnrichedMarkdownText, type LinkPressEvent } from "react-native-enriched-markdown";
import { withUnistyles } from "react-native-unistyles";
import {
  useAssistantFileLinkActions,
  useAssistantFileLinkEnvironment,
} from "@/assistant-file-links";
import { useStableEvent } from "@/hooks/use-stable-event";
import { matchCommandLink, useAgentCommandHints, type CommandHints } from "@/agent-commands";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { openExternalUrl } from "@/utils/open-external-url";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import type { Theme } from "@/styles/theme";
import { isWeb } from "@/constants/platform";
import { density, resolveDensity } from "@/styles/density";
import { applyMarkdownStyleVariant, type MarkdownStyleVariant } from "@/styles/markdown-styles";
import { useWorkspaceBrowserLinkOpener } from "@/workspace/browser-link-opener";
import { MarkdownBlockStack } from "./block-stack";
import { WEB_RENDERERS } from "./renderers";
import { createMarkdownStyles } from "./styles";
import { PENDING_MARKDOWN_IMAGE } from "./source";
import {
  createStreamingMarkdownSplitState,
  splitStreamingMarkdown,
  type StreamingMarkdownSplitState,
} from "./streaming";
import { useMarkdownSource, type MarkdownImageContext } from "./images";

import { MermaidFence, MermaidStreamingContext, splitMermaidFences } from "./fence/mermaid";

const ThemedMarkdown = withUnistyles(EnrichedMarkdownText);
const MD4C_FLAGS = { latexMath: false, hardSoftBreaks: true, admonitions: true };

type MarkdownStyleMapping = (
  theme: Theme,
  rt: { breakpoint?: string },
) => ReturnType<typeof applyMarkdownStyleVariant>;

// One mapping per option set, kept for the life of the app: `uniProps` re-resolves whenever its
// function identity changes, so the mapping for a given set has to be stable.
const markdownStyles = new Map<string, MarkdownStyleMapping>();

function markdownStyle(compact: boolean, muted: boolean, variant: Required<MarkdownStyleVariant>) {
  // Muted text is for compact surfaces only.
  const mutedText = compact && muted;
  const key = `${compact}|${mutedText}|${variant.subdued}|${variant.flatHeadings}|${variant.proseMeasure}`;
  let mapping = markdownStyles.get(key);
  if (!mapping) {
    // Reading the breakpoint here makes Unistyles restyle the text when the layout crosses it.
    mapping = (theme, rt) =>
      applyMarkdownStyleVariant(
        theme,
        createMarkdownStyles(theme, {
          compact,
          muted: mutedText,
          blockGap: resolveDensity(rt, density.blockGap),
        }),
        variant,
      );
    markdownStyles.set(key, mapping);
  }
  return mapping;
}

export interface MarkdownRendererProps extends MarkdownImageContext, MarkdownStyleVariant {
  text: string;
  compact?: boolean;
  /** Muted text colour. Compact surfaces only. */
  muted?: boolean;
  selectable?: boolean;
  streaming?: boolean;
  onLinkPress?: (url: string) => unknown;
  agentCommands?: boolean;
}

/** All Markdown surfaces share the same engine and source adaptation. */
export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  const streaming = !!props.streaming;
  // Only completed lines affect block closure. Do not run mdast on every reveal frame.
  const completeLines = streaming ? props.text.slice(0, props.text.lastIndexOf("\n") + 1) : "";
  const splitStateRef = useRef<StreamingMarkdownSplitState | null>(null);
  const boundary = useMemo(() => {
    if (!streaming) return 0;
    splitStateRef.current ??= createStreamingMarkdownSplitState();
    return splitStreamingMarkdown(completeLines, true, splitStateRef.current).head.length;
  }, [completeLines, streaming]);
  const Part = props.agentCommands ? CommandMarkdownPart : MarkdownPart;
  if (!streaming || boundary === 0) return <Part {...props} />;
  return (
    <MarkdownBlockStack>
      <Part {...props} text={props.text.slice(0, boundary)} />
      <Part {...props} text={props.text.slice(boundary)} />
    </MarkdownBlockStack>
  );
});

const CommandMarkdownPart = memo(function CommandMarkdownPart(props: MarkdownRendererProps) {
  const commandHints = useAgentCommandHints();
  return <MarkdownPart {...props} commandHints={commandHints} />;
});

const MarkdownPart = memo(function MarkdownPart({
  text,
  compact = false,
  muted = false,
  selectable = true,
  streaming = false,
  onLinkPress,
  subdued = false,
  flatHeadings = false,
  proseMeasure = false,
  agentCommands: _agentCommands,
  commandHints = null,
  ...imageContext
}: MarkdownRendererProps & { commandHints?: CommandHints | null }) {
  const environment = useAssistantFileLinkEnvironment();
  const actions = useAssistantFileLinkActions();
  const openInWorkspaceBrowser = useWorkspaceBrowserLinkOpener();
  const forgeShorthand = useForgeShorthand();
  const client =
    imageContext.client ??
    (environment.client?.readFile
      ? { readFile: environment.client.readFile.bind(environment.client) }
      : undefined);
  const { markdown, imageSources, linkRecognition, linkSource } = useMarkdownSource(
    text,
    {
      workspaceRoot: environment.workspaceRoot,
      serverId: environment.serverId,
      ...imageContext,
      client,
    },
    { commandNames: commandHints?.names, forgeReferencePattern: forgeShorthand?.pattern },
    streaming,
  );
  const [image, setImage] = useState<ImageLightboxSource | null>(null);
  const pressLink = useStableEvent(({ url, sourceType }: LinkPressEvent) => {
    const command = commandHints && matchCommandLink(url, sourceType, commandHints.names);
    if (command) {
      commandHints.insert(command);
      return;
    }
    const forgeUrl = sourceType === "text" ? forgeShorthand?.resolve(url) : null;
    if (forgeUrl) {
      void openExternalUrl(forgeUrl);
      return;
    }
    const source = linkSource(url, sourceType);
    const isFile = actions.canResolveFile(source);
    if (onLinkPress && !isFile) onLinkPress(url);
    // A file-link provider sends web links to the workspace browser; without one, do it here.
    else if (isFile || environment.onOpenExternalUrl || !openInWorkspaceBrowser?.(url)) {
      actions.open(source, "preferred");
    }
  });
  const pressImage = useStableEvent(({ url }: { url: string }) => {
    if (url !== PENDING_MARKDOWN_IMAGE) setImage({ type: "uri", uri: url });
  });
  const closeImage = useStableEvent(() => setImage(null));
  const segments = useMemo(
    () =>
      isWeb ? [{ kind: "markdown", id: "0", source: markdown }] : splitMermaidFences(markdown),
    [markdown],
  );
  return (
    <MermaidStreamingContext.Provider value={streaming}>
      <MarkdownBlockStack imageSources={imageSources}>
        {segments.map((segment) =>
          segment.kind === "mermaid" ? (
            <MermaidFence key={`${segment.kind}:${segment.id}`} code={segment.source} />
          ) : (
            <ThemedMarkdown
              key={`${segment.kind}:${segment.id}`}
              markdown={segment.source}
              uniProps={markdownStyle(compact, muted, { subdued, flatHeadings, proseMeasure })}
              flavor="github"
              selectable={selectable}
              md4cFlags={MD4C_FLAGS}
              linkRecognition={linkRecognition}
              enableTaskListItemToggle={false}
              enableLinkPreview={false}
              enableBlockContextMenu={false}
              // JS reveal owns pacing; native fade animation is a separate experiment.
              streamingAnimation={false}
              onLinkPress={pressLink}
              onImagePress={pressImage}
              renderers={isWeb ? WEB_RENDERERS : undefined}
            />
          ),
        )}
      </MarkdownBlockStack>
      {image ? <AttachmentLightbox source={image} onClose={closeImage} /> : null}
    </MermaidStreamingContext.Provider>
  );
});
