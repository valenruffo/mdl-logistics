"use client";

import { useEffect, useId, useRef, useState } from "react";
import dcv from "dcv";
import type { Authentication, Connection } from "dcv";

export interface DcvLiveViewProps {
  signedUrl: string;
  remoteWidth?: number;
  remoteHeight?: number;
  onConnected?: () => void;
  onError?: (message: string) => void;
  onDisconnected?: () => void;
}

const CONNECTION_ERROR = "No se pudo conectar con la vista remota.";
const AUTHENTICATION_ERROR = "No se pudo autenticar la vista remota.";
const DEFAULT_REMOTE_WIDTH = 1280;
const DEFAULT_REMOTE_HEIGHT = 800;

// DCV errors can contain the signed URL or credentials. Only expose the
// numeric error code, never the original message or any other error data.
function safeMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "number" && Number.isFinite(code)) {
      return `${CONNECTION_ERROR} (código ${code}).`;
    }
  }
  return CONNECTION_ERROR;
}

export function DcvLiveView({
  signedUrl,
  remoteWidth = DEFAULT_REMOTE_WIDTH,
  remoteHeight = DEFAULT_REMOTE_HEIGHT,
  onConnected,
  onError,
  onDisconnected,
}: DcvLiveViewProps) {
  const reactId = useId();
  const divId = `dcv-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const authenticationRef = useRef<Authentication | null>(null);
  const connectionRef = useRef<Connection | null>(null);
  const connectedRef = useRef(false);
  const callbacksRef = useRef({ onConnected, onError, onDisconnected });
  const remoteSizeRef = useRef({ width: remoteWidth, height: remoteHeight });
  const [scale, setScale] = useState(1);

  useEffect(() => {
    callbacksRef.current = { onConnected, onError, onDisconnected };
  }, [onConnected, onError, onDisconnected]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    remoteSizeRef.current = { width: remoteWidth, height: remoteHeight };

    const updateScale = () => {
      const availableWidth = container.clientWidth;
      const availableHeight = container.clientHeight;
      if (availableWidth <= 0 || availableHeight <= 0) return;
      setScale(
        Math.min(
          availableWidth / remoteWidth,
          availableHeight / remoteHeight,
        ),
      );
    };

    updateScale();
    const resizeObserver = new ResizeObserver(updateScale);
    resizeObserver.observe(container);
    window.addEventListener("resize", updateScale);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", updateScale);
    };
  }, [remoteWidth, remoteHeight]);

  useEffect(() => {
    let mounted = true;

    authenticationRef.current = null;
    connectionRef.current = null;
    connectedRef.current = false;

    const httpExtraSearchParams = () => {
      try {
        return new URL(signedUrl).searchParams;
      } catch {
        return new URLSearchParams();
      }
    };

    const reportError = (error: unknown) => {
      if (mounted) callbacksRef.current.onError?.(safeMessage(error));
    };

    try {
      dcv.setLogLevel(dcv.LogLevel.WARN);
      const authentication = dcv.authenticate(signedUrl, {
        promptCredentials: () => {},
        error: (_authentication, error) => reportError(error),
        success: (_authentication, data) => {
          if (!mounted) return;

          const { sessionId, authToken } = data[0] ?? {};
          if (!sessionId || !authToken) {
            callbacksRef.current.onError?.(AUTHENTICATION_ERROR);
            return;
          }

          try {
            dcv
              .connect({
                url: signedUrl,
                sessionId,
                authToken,
                baseUrl: "/nice-dcv-web-client-sdk/dcvjs-esm",
                divId,
                observers: {
                  httpExtraSearchParams,
                  disconnect: () => {
                    if (mounted) callbacksRef.current.onDisconnected?.();
                  },
                },
                clipboardAutoSync: true,
                dynamicAudioTuning: true,
                connectionFailureRetryAttempts: 0,
              })
              .then((connection) => {
                if (!mounted) {
                  connection.disconnect();
                  return;
                }
                connectionRef.current = connection;
                connectedRef.current = true;

                // The standalone SDK wrapper requests the display layout in
                // onConnectionEstablished. Without it the remote paints one
                // frame and then stops updating.
                try {
                  const layoutRequest = connection.requestDisplayLayout?.([
                    {
                      name: "Main Display",
                      rect: {
                        x: 0,
                        y: 0,
                        width: remoteSizeRef.current.width,
                        height: remoteSizeRef.current.height,
                      },
                      primary: true,
                    },
                  ]);
                  void layoutRequest?.catch(() => {});
                } catch {
                  // Layout negotiation is best-effort; keep the connection.
                }

                callbacksRef.current.onConnected?.();
              })
              .catch((error: unknown) => reportError(error));
          } catch (error) {
            reportError(error);
          }
        },
        httpExtraSearchParams,
      });

      if (typeof authentication.cancel === "function") {
        authenticationRef.current = authentication;
      }
    } catch (error) {
      reportError(error);
    }

    return () => {
      mounted = false;
      if (!connectedRef.current) authenticationRef.current?.cancel?.();
      authenticationRef.current = null;
      connectionRef.current?.disconnect();
      connectionRef.current = null;
    };
  }, [signedUrl, divId]);

  return (
    <div
      className="flex h-full w-full items-center justify-center overflow-hidden"
      ref={containerRef}
    >
      <div
        style={{
          width: remoteWidth * scale,
          height: remoteHeight * scale,
          flex: "0 0 auto",
        }}
      >
        <div
          id={divId}
          style={{
            width: remoteWidth,
            height: remoteHeight,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
        />
      </div>
    </div>
  );
}