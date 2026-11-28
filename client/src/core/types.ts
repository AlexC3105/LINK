export type User = { id: string; email: string };

export type Tokens = { accessToken: string; refreshToken: string; accessTokenExpiresIn: number };

export type ServerMessage = {
  id: string;
  conversation_id: string;
  client_message_id: string;
  seq: number;
  sender_id: string;
  text: string;
  created_at: string;
  // Present on your own messages in history: the recipient's receipt times.
  delivered_at?: string | null;
  read_at?: string | null;
};

export type Conversation = {
  id: string;
  peer: User;
  last_seq: number;
  created_at: string;
  updated_at: string;
};

export type IncomingRequest = { id: string; requester_email: string; created_at: string };

export type OutgoingRequest = {
  id: string;
  recipient_email: string;
  status: 'pending' | 'accepted';
  conversation_id: string | null;
  created_at: string;
};

export type Presence = { online: boolean; last_seen_at: string | null };
