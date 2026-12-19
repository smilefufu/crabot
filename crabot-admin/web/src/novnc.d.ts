declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, connection: WebSocket, options: { credentials: { password: string } })
    scaleViewport: boolean
    disconnect(): void
  }
}
