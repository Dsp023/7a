

export type ChannelType = "cli" | "web" | "telegram";

export interface InboundMessage {
    id: string;
    channel:ChannelType;
    sessionId:string;
    senderId: string;
    text:string;
    receivedAt:string;
}
export interface ChannelAdapter {
  readonly channel: ChannelType;
  start(): Promise<void>;
  stop(): Promise<void>;
}