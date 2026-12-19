import type { HostStatus } from "../bridge/types";

export function isHostConnecting(status: HostStatus | undefined): boolean {
  return (
    status === "starting" ||
    status === "connecting" ||
    status === "reconnecting"
  );
}

export function formatHostStatusShort(status: HostStatus): string {
  switch (status) {
    case "online":
      return "在线";
    case "starting":
      return "正在启动…";
    case "connecting":
      return "正在连接…";
    case "reconnecting":
      return "正在重连…";
    case "degraded":
      return "异常";
    case "offline":
      return "离线";
  }
}

export function formatHostStatusFull(status: HostStatus): string {
  switch (status) {
    case "online":
      return "在线";
    case "starting":
      return "正在启动…";
    case "connecting":
      return "正在连接…";
    case "reconnecting":
      return "正在重连…";
    case "degraded":
      return "连接异常";
    case "offline":
      return "离线";
  }
}

export function hostStatusDotClass(status: HostStatus): string {
  if (status === "online") return "dot-online";
  if (isHostConnecting(status)) return "dot-working";
  if (status === "degraded") return "dot-degraded";
  return "dot-offline";
}
