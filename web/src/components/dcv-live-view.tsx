"use client";

import { useEffect, useId, useRef } from "react";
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
  remoteWidth,
  remoteHeight,
  onConnected,
  onError,
  onDisconnected,
}: DcvLiveViewProps) {
  const reactId = useId();
  const divId = `dcv-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const authenticationRef = useRef<Authentication | null>(null);
  const connectionRef = useRef<Connection | null>(null);
  const connectedRef = useRef(false);
  const callbacksRef = useRef({ onConnected, onError, onDisconnected });

  useEffect(() => {
    callbacksRef.current = { onConnected, onError, onDisconnected };
  }, [onConnected, onError, onDisconnected]);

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
      id={divId}
      style={{
        width: remoteWidth,
        height: remoteHeight,
        maxWidth: "100%",
        overflow: "auto",
      }}
    />
  );
}