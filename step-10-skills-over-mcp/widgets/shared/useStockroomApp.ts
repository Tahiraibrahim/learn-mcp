import { useCallback, useEffect, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react";

export interface ToolResultLike {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export function extractErrorMessage(result: ToolResultLike | null | undefined): string {
  const firstText = result?.content?.find((item) => item.type === "text")?.text;
  if (firstText && firstText.trim()) {
    return firstText.trim();
  }
  return "The server returned an error while running that tool.";
}

export function extractStructuredPayload<T>(
  result: ToolResultLike | null | undefined,
): T | null {
  if (!result || result.isError) {
    return null;
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (!text) {
    return null;
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return null;
    }
  }
  const jsonStart = trimmed.indexOf("\n{");
  if (jsonStart >= 0) {
    try {
      return JSON.parse(trimmed.slice(jsonStart + 1)) as T;
    } catch {
      return null;
    }
  }
  return null;
}

export function formatMoney(amount: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

export interface StockroomAppState<TPayload> {
  app: App | null;
  isConnected: boolean;
  connectionError: Error | null;
  theme: "light" | "dark";
  hostContext: McpUiHostContext | undefined;
  toolInput: Record<string, unknown> | null;
  payload: TPayload | null;
  toolError: string | null;
  isLoading: boolean;
  callTool: <TResult>(
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ data: TResult | null; error: string | null }>;
  setPayload: (next: TPayload | null) => void;
  setToolError: (err: string | null) => void;
}

export function useStockroomApp<TPayload>(
  appName: string,
  parsePayload?: (raw: ToolResultLike) => TPayload | null,
): StockroomAppState<TPayload> {
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [payload, setPayload] = useState<TPayload | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(
    undefined,
  );

  const parser = parsePayload ?? extractStructuredPayload<TPayload>;

  const { app, isConnected, error: connectionError } = useApp({
    appInfo: { name: appName, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = (input) => {
        setToolError(null);
        const args = (input as { arguments?: Record<string, unknown> } | undefined)?.arguments;
        if (args && typeof args === "object") {
          setToolInput(args);
        }
      };
      createdApp.ontoolresult = (result) => {
        const res = result as ToolResultLike;
        if (res.isError) {
          setToolError(extractErrorMessage(res));
          return;
        }
        const parsed = parser(res);
        if (parsed !== null) {
          setToolError(null);
          setPayload(parsed);
        }
      };
      createdApp.ontoolcancelled = (params) => {
        setIsLoading(false);
        setToolError(params.reason ? `Cancelled: ${params.reason}` : "Tool call cancelled.");
      };
      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...prev, ...ctx }));
      };
    },
  });

  useEffect(() => {
    if (isConnected && app) {
      setHostContext(app.getHostContext());
    }
  }, [isConnected, app]);

  useHostStyles(app, hostContext ?? app?.getHostContext());
  const theme = useDocumentTheme();

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const callTool = useCallback(
    async <TResult,>(name: string, args: Record<string, unknown>) => {
      if (!app) {
        return { data: null, error: "Widget is not connected to the host yet." };
      }
      setIsLoading(true);
      setToolError(null);
      try {
        const result = (await app.callServerTool({
          name,
          arguments: args,
        })) as ToolResultLike;
        if (result.isError) {
          const message = extractErrorMessage(result);
          setToolError(message);
          return { data: null, error: message };
        }
        const data = extractStructuredPayload<TResult>(result);
        if (!data) {
          const message = "Received an unexpected response format from the server.";
          setToolError(message);
          return { data: null, error: message };
        }
        return { data, error: null };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Tool call failed unexpectedly.";
        setToolError(message);
        return { data: null, error: message };
      } finally {
        setIsLoading(false);
      }
    },
    [app],
  );

  return {
    app,
    isConnected,
    connectionError,
    theme,
    hostContext,
    toolInput,
    payload,
    toolError,
    isLoading,
    callTool,
    setPayload,
    setToolError,
  };
}
