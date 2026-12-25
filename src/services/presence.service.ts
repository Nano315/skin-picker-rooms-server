import type { Socket } from "socket.io";
import { logger } from "../utils/logger";
import { redactPuuid } from "../utils/redact";

/**
 * Information stored for each connected user
 */
export interface ConnectionInfo {
  socketId: string;
  summonerName: string;
  connectedAt: Date;
}

/**
 * PresenceManager tracks which users are connected by PUUID.
 * Used to determine friend online status and route invitations.
 */
class PresenceManager {
  // PUUID -> ConnectionInfo
  private connections = new Map<string, ConnectionInfo>();

  // SocketId -> PUUID (reverse lookup)
  private socketToPuuid = new Map<string, string>();

  // PUUID -> friends list (stored during identify for offline notifications)
  private friendsMap = new Map<string, string[]>();

  // PUUID -> players of their League lobby, as they declare it
  private lobbies = new Map<string, string[]>();

  /**
   * Register a user's presence after identity verification.
   * Rejette si un autre socket est deja identifie sur ce PUUID, afin d'empecher
   * l'usurpation d'identite (un attaquant pouvant se faire passer pour la
   * victime et intercepter ses invitations).
   * @returns `{ ok: true }` en cas de succes, `{ ok: false, reason }` sinon.
   */
  identify(
    socket: Socket,
    puuid: string,
    summonerName: string
  ): { ok: true } | { ok: false; reason: "puuid_taken" } {
    const existingInfo = this.connections.get(puuid);
    if (existingInfo && existingInfo.socketId !== socket.id) {
      // Socket.io emet `disconnect` quand une connexion meurt, ce qui nettoie
      // la map. Donc arriver ici = soit double identify du meme client (bug),
      // soit une autre machine tente d'usurper le PUUID.
      logger.warn(
        `[presence] Rejected identify from socket ${socket.id}: PUUID ${redactPuuid(puuid)} already claimed by socket ${existingInfo.socketId}`
      );
      return { ok: false, reason: "puuid_taken" };
    }

    // `socketToPuuid` est une relation 1<->1 : si ce socket etait deja identifie
    // sur un AUTRE puuid, il faut liberer le precedent avant de l'ecraser.
    //
    // Sans cela, un socket qui s'identifie en boucle avec des puuid differents
    // laissait une entree orpheline dans `connections` a chaque tour : fuite
    // memoire non bornee, et surtout les puuid ainsi squattes restaient "en
    // ligne" pour toujours — le garde anti-usurpation ci-dessus se retournait
    // alors contre le vrai proprietaire, qui ne pouvait plus jamais
    // s'identifier. Le socket restait par ailleurs abonne au canal
    // `user:<puuid>` de chacun, et interceptait donc leurs invitations.
    const previousPuuid = this.socketToPuuid.get(socket.id);
    if (previousPuuid && previousPuuid !== puuid) {
      this.connections.delete(previousPuuid);
      this.friendsMap.delete(previousPuuid);
      this.lobbies.delete(previousPuuid);
      socket.leave(`user:${previousPuuid}`);
      logger.info(
        `[presence] Socket ${socket.id} re-identified: released previous PUUID ${redactPuuid(previousPuuid)}`
      );
    }

    this.connections.set(puuid, {
      socketId: socket.id,
      summonerName,
      connectedAt: new Date(),
    });
    this.socketToPuuid.set(socket.id, puuid);

    // Join the user's personal room for targeted messaging
    socket.join(`user:${puuid}`);

    logger.info(`[presence] ${summonerName} (${redactPuuid(puuid)}) identified`);
    return { ok: true };
  }

  /**
   * Handle user disconnection
   * @param socketId - The socket ID that disconnected
   * @returns The PUUID of the disconnected user, or null if not found
   */
  disconnect(socketId: string): string | null {
    const puuid = this.socketToPuuid.get(socketId);
    if (!puuid) {
      return null;
    }

    this.connections.delete(puuid);
    this.socketToPuuid.delete(socketId);
    this.friendsMap.delete(puuid);
    this.lobbies.delete(puuid);

    logger.info(`[presence] ${redactPuuid(puuid)} disconnected`);
    return puuid;
  }

  /**
   * Check if a user is currently online
   * @param puuid - The PUUID to check
   */
  isOnline(puuid: string): boolean {
    return this.connections.has(puuid);
  }

  /**
   * Get list of online friends from a list of PUUIDs
   * @param friendPuuids - Array of friend PUUIDs to check
   * @returns Array of PUUIDs that are currently online
   */
  getOnlineFriends(friendPuuids: string[]): string[] {
    return friendPuuids.filter((puuid) => this.isOnline(puuid));
  }

  /**
   * Get the socket ID for a user
   * @param puuid - The user's PUUID
   */
  getSocketId(puuid: string): string | null {
    return this.connections.get(puuid)?.socketId ?? null;
  }

  /**
   * Get the summoner name for a user
   * @param puuid - The user's PUUID
   */
  getSummonerName(puuid: string): string | null {
    return this.connections.get(puuid)?.summonerName ?? null;
  }

  /**
   * Get PUUID from socket ID (reverse lookup)
   * @param socketId - The socket ID
   */
  getPuuidBySocketId(socketId: string): string | null {
    return this.socketToPuuid.get(socketId) ?? null;
  }

  /**
   * Store the friends list for a user (for offline notifications)
   * @param puuid - The user's PUUID
   * @param friends - Array of friend PUUIDs
   */
  setFriends(puuid: string, friends: string[]): void {
    this.friendsMap.set(puuid, friends);
  }

  /**
   * Get the stored friends list for a user
   * @param puuid - The user's PUUID
   */
  getFriends(puuid: string): string[] | null {
    return this.friendsMap.get(puuid) ?? null;
  }

  /** Store the League lobby a user says they are in */
  setLobby(puuid: string, members: string[]): void {
    this.lobbies.set(puuid, members);
  }

  /**
   * Online players in the same League lobby. Both must have declared the other:
   * knowing someone's PUUID must not be enough to see them online or invite them.
   */
  getLobbyMates(puuid: string): string[] {
    return (this.lobbies.get(puuid) ?? []).filter(
      (mate) => mate !== puuid && this.lobbies.get(mate)?.includes(puuid)
    );
  }

  /**
   * Get the connection info for a user
   * @param puuid - The user's PUUID
   */
  getConnectionInfo(puuid: string): ConnectionInfo | null {
    return this.connections.get(puuid) ?? null;
  }

  /**
   * Get total number of connected users (for monitoring)
   */
  getConnectionCount(): number {
    return this.connections.size;
  }
}

// Export singleton instance
export const presenceManager = new PresenceManager();
