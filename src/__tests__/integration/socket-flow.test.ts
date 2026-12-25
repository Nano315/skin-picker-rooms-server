// Ensure we use real socket.io, not the mock
jest.unmock('socket.io');

import { httpServer, io } from '../../server';
import { io as Client, Socket as ClientSocket } from 'socket.io-client';
import type { Server } from 'http';
import request from 'supertest';
import { RoomService } from '../../services/room.service';

describe('Socket.io Integration Flow', () => {
  let server: Server;
  let clientSocket1: ClientSocket;
  let clientSocket2: ClientSocket;
  let port: number;
  let roomCode: string;
  let roomId: string;
  let member1Id: string;
  let member2Id: string;
  let member1Token: string;
  let member2Token: string;

  beforeAll((done) => {
    server = httpServer.listen(0, () => {
      const address = server.address();
      if (typeof address === 'object' && address !== null) {
        port = address.port;
      }
      done();
    });
  });

  afterAll((done) => {
    io.close();
    server.close(done);
  });
  
  beforeEach(async () => {
    // Reset room service singleton for a clean state
    const roomService = RoomService.getInstance();
    (roomService as any).rooms.clear();
    (roomService as any).roomsByCode.clear();

    // 1. Create a room via HTTP
    const createRes = await request(httpServer)
      .post('/rooms')
      .send({ name: 'Owner' });
    
    expect(createRes.status).toBe(200);
    roomCode = createRes.body.room.code;
    roomId = createRes.body.room.id;
    member1Id = createRes.body.memberId;
    member1Token = createRes.body.memberToken;

    // 2. Join the room via HTTP
    const joinRes = await request(httpServer)
      .post('/rooms/join')
      .send({ code: roomCode, name: 'Player2' });

    expect(joinRes.status).toBe(200);
    member2Id = joinRes.body.memberId;
    member2Token = joinRes.body.memberToken;
  });

  afterEach(() => {
    clientSocket1?.disconnect();
    clientSocket2?.disconnect();
  });

  it('should reflect selection updates to other members in the room', (done) => {
    // Connect both clients to the socket server
    const client1Address = `http://localhost:${port}`;
    clientSocket1 = Client(client1Address, { forceNew: true });
    clientSocket2 = Client(client1Address, { forceNew: true });

    let connectedClients = 0;
    let updateSent = false;

    const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
            // Both clients are connected, now join rooms
            clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
            clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
    };

    clientSocket1.on('connect', onConnect);
    clientSocket2.on('connect', onConnect);

    // Listen for room-state updates on client 2
    clientSocket2.on('room-state', (roomState) => {
      // Only check after we've sent the update
      if (!updateSent) return;

      try {
        const updatedMember = roomState.members.find((m: any) => m.id === member1Id);
        expect(updatedMember).toBeDefined();
        expect(updatedMember.skinId).toBe(123);
        expect(updatedMember.chromaId).toBe(456);
        done();
      } catch (error) {
        done(error);
      }
    });

    // After some time to ensure joins are processed, client 1 sends an update
    setTimeout(() => {
        updateSent = true;
        clientSocket1.emit('update-selection', {
            roomId,
            memberId: member1Id,
            memberToken: member1Token,
            // `championId` fait partie du contrat UpdateSelectionPayload et est
            // toujours envoye par le client reel (roomsClient.sendSelection).
            championId: 1,
            skinId: 123,
            chromaId: 456,
        });
    }, 500); // Give time for server to process join events
  });

  it('should handle multiple members updating selections simultaneously', (done) => {
    const client1Address = `http://localhost:${port}`;
    clientSocket1 = Client(client1Address, { forceNew: true });
    clientSocket2 = Client(client1Address, { forceNew: true });

    let connectedClients = 0;
    let updateCount = 0;

    const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
            clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
            clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
    };

    clientSocket1.on('connect', onConnect);
    clientSocket2.on('connect', onConnect);

    // Track updates received on client 1
    clientSocket1.on('room-state', (roomState) => {
      const m1 = roomState.members.find((m: any) => m.id === member1Id);
      const m2 = roomState.members.find((m: any) => m.id === member2Id);

      // Check if both members have updated their selections
      if (m1?.skinId === 111 && m2?.skinId === 222) {
        try {
          expect(m1.chromaId).toBe(1111);
          expect(m2.chromaId).toBe(2222);
          done();
        } catch (error) {
          done(error);
        }
      }
    });

    // Both clients send updates after joining
    setTimeout(() => {
        clientSocket1.emit('update-selection', {
            roomId,
            memberId: member1Id,
            memberToken: member1Token,
            championId: 1,
            skinId: 111,
            chromaId: 1111,
        });
        clientSocket2.emit('update-selection', {
            roomId,
            memberId: member2Id,
            memberToken: member2Token,
            championId: 2,
            skinId: 222,
            chromaId: 2222,
        });
    }, 500);
  });

  it('should allow non-owner client to rejoin after disconnect (while owner stays)', (done) => {
    const clientAddress = `http://localhost:${port}`;
    clientSocket1 = Client(clientAddress, { forceNew: true }); // Owner
    clientSocket2 = Client(clientAddress, { forceNew: true }); // Player2 (will disconnect/reconnect)

    let connectedClients = 0;
    let hasPlayer2Disconnected = false;

    const onConnect = () => {
      connectedClients++;
      if (connectedClients === 2) {
        // Both connected, have them join the room
        clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
        clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });

        // After joining, disconnect player2 and have them rejoin via HTTP then socket
        setTimeout(() => {
          hasPlayer2Disconnected = true;
          clientSocket2.disconnect();

          // After disconnect, rejoin via HTTP (as new member) and socket
          setTimeout(async () => {
            const joinRes = await request(httpServer)
              .post('/rooms/join')
              .send({ code: roomCode, name: 'Player2Rejoined' });

            expect(joinRes.status).toBe(200);
            const newMemberId = joinRes.body.memberId;
            const newMemberToken = joinRes.body.memberToken;

            // Connect with new socket and join
            clientSocket2 = Client(clientAddress, { forceNew: true });
            clientSocket2.on('connect', () => {
              clientSocket2.emit('join-room', { roomId, memberId: newMemberId, memberToken: newMemberToken });
            });

            clientSocket2.on('room-state', (roomState) => {
              try {
                // Room should now have the owner and the rejoined player
                expect(roomState.members.length).toBeGreaterThanOrEqual(2);
                const rejoinedMember = roomState.members.find((m: any) => m.id === newMemberId);
                expect(rejoinedMember).toBeDefined();
                expect(rejoinedMember.name).toBe('Player2Rejoined');
                done();
              } catch (error) {
                done(error);
              }
            });
          }, 100);
        }, 300);
      }
    };

    clientSocket1.on('connect', onConnect);
    clientSocket2.on('connect', onConnect);
  }, 10000); // Increase timeout for reconnection test

  describe('suggest-color event (Bug Fix Story 1.1)', () => {
    it('should broadcast color-suggestion-received with correct memberId', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // Owner
      clientSocket2 = Client(clientAddress, { forceNew: true }); // Player2 (suggester)

      let connectedClients = 0;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
          clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
          clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      // Owner listens for color suggestions
      clientSocket1.on('color-suggestion-received', (payload) => {
        try {
          // Verify payload structure and values
          expect(payload.memberId).toBe(member2Id); // Uses memberId, not senderId
          expect(payload.senderName).toBe('Player2');
          expect(payload.skinId).toBe(1001);
          expect(payload.chromaId).toBe(1001001);
          done();
        } catch (error) {
          done(error);
        }
      });

      // Player2 sends a color suggestion after joining
      setTimeout(() => {
        clientSocket2.emit('suggest-color', {
          roomId,
          memberId: member2Id,
          memberToken: member2Token,
          skinId: 1001,
          chromaId: 1001001,
        });
      }, 500);
    });

    it('should allow owner to receive their own suggestion', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // Owner

      clientSocket1.on('connect', () => {
        clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
      });

      // Owner listens for color suggestions (including their own)
      clientSocket1.on('color-suggestion-received', (payload) => {
        try {
          expect(payload.memberId).toBe(member1Id);
          expect(payload.senderName).toBe('Owner');
          expect(payload.skinId).toBe(2002);
          expect(payload.chromaId).toBe(2002002);
          done();
        } catch (error) {
          done(error);
        }
      });

      // Owner sends their own suggestion (edge case)
      setTimeout(() => {
        clientSocket1.emit('suggest-color', {
          roomId,
          memberId: member1Id,
          memberToken: member1Token,
          skinId: 2002,
          chromaId: 2002002,
        });
      }, 500);
    });

    it('should include all required fields in color-suggestion-received payload', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // Owner
      clientSocket2 = Client(clientAddress, { forceNew: true }); // Player2

      let connectedClients = 0;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
          clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
          clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      clientSocket1.on('color-suggestion-received', (payload) => {
        try {
          // Verify all required fields exist
          expect(payload).toHaveProperty('memberId');
          expect(payload).toHaveProperty('senderName');
          expect(payload).toHaveProperty('skinId');
          expect(payload).toHaveProperty('chromaId');

          // Verify correct types
          expect(typeof payload.memberId).toBe('string');
          expect(typeof payload.senderName).toBe('string');
          expect(typeof payload.skinId).toBe('number');
          expect(typeof payload.chromaId).toBe('number');

          done();
        } catch (error) {
          done(error);
        }
      });

      setTimeout(() => {
        clientSocket2.emit('suggest-color', {
          roomId,
          memberId: member2Id,
          memberToken: member2Token,
          skinId: 999,
          chromaId: 9999,
        });
      }, 500);
    });
  });



  describe('apply-skin-line-synergy (Story 6.6)', () => {
    it('should apply a skin line synergy and broadcast combo + room state', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true });
      clientSocket2 = Client(clientAddress, { forceNew: true });

      let connectedClients = 0;
      let applySent = false;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
          clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
          clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      // First, submit options with shared skin line
      setTimeout(() => {
        clientSocket1.emit('owned-options', {
          roomId,
          memberId: member1Id,
          memberToken: member1Token,
          championId: 1,
          championAlias: 'Ahri',
          options: [
            { skinId: 103015, chromaId: 0, auraColor: null, skinLineId: 10, skinLineName: 'Star Guardian' },
          ],
        });
        clientSocket2.emit('owned-options', {
          roomId,
          memberId: member2Id,
          memberToken: member2Token,
          championId: 2,
          championAlias: 'Lux',
          options: [
            { skinId: 103017, chromaId: 0, auraColor: null, skinLineId: 10, skinLineName: 'Star Guardian' },
          ],
        });
      }, 500);

      // Wait for options processing + auto-apply cooldown, then apply skin line synergy
      setTimeout(() => {
        applySent = true;
        clientSocket1.emit('apply-skin-line-synergy', {
          roomId,
          memberId: member1Id,
          memberToken: member1Token,
          skinLineId: 10,
        });
      }, 2000);

      clientSocket2.on('group-apply-combo', (payload) => {
        if (!applySent) return; // Ignore auto-apply events
        try {
          expect(payload.picks).toBeDefined();
          expect(payload.picks.length).toBeGreaterThanOrEqual(2);
          done();
        } catch (error) {
          done(error);
        }
      });
    }, 10000);

    it('should reject apply-skin-line-synergy with invalid skinLineId', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true });

      clientSocket1.on('connect', () => {
        clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
      });

      clientSocket1.on('error', (payload) => {
        try {
          expect(payload.code).toBe('INVALID_PAYLOAD');
          done();
        } catch (error) {
          done(error);
        }
      });

      setTimeout(() => {
        clientSocket1.emit('apply-skin-line-synergy', {
          roomId,
          memberId: member1Id,
          memberToken: member1Token,
          skinLineId: 99999,
        });
      }, 500);
    });
  });

  describe('team combination', () => {
    const line = (skinLineId: number, skinId: number) => ({
      skinId, chromaId: 0, auraColor: null, skinLineId, skinLineName: `Line ${skinLineId}`,
    });
    const next = (socket: ClientSocket, event: string) =>
      new Promise<any>((resolve) => socket.once(event, resolve));
    const owner = () => ({ roomId, memberId: member1Id, memberToken: member1Token });
    const player = () => ({ roomId, memberId: member2Id, memberToken: member2Token });
    let combos: any[];

    /** Deux joueurs connectes a la room ; les combinaisons recues sont comptees. */
    beforeEach(async () => {
      clientSocket1 = Client(`http://localhost:${port}`, { forceNew: true });
      clientSocket2 = Client(`http://localhost:${port}`, { forceNew: true });
      await send(clientSocket1, 'join-room', owner());
      await send(clientSocket2, 'join-room', player());
      combos = [];
      clientSocket1.on('group-apply-combo', (combo) => combos.push(combo));
    });

    /**
     * Emet puis attend l'etat de room qui suit. Toujours lu sur le premier
     * joueur : chaque socket recoit aussi les etats dus aux autres.
     */
    async function send(socket: ClientSocket, event: string, payload: object) {
      const state = next(clientSocket1, 'room-state');
      socket.emit(event, payload);
      return state;
    }

    it('applies one combination once everyone has answered, even without a skin', async () => {
      const joined = await request(httpServer).post('/rooms/join').send({ code: roomCode, name: 'Zed' });
      const zed = { roomId, memberId: joined.body.memberId, memberToken: joined.body.memberToken };

      await send(clientSocket1, 'owned-options', { ...owner(), championId: 1, options: [line(10, 100)] });
      await send(clientSocket2, 'owned-options', { ...player(), championId: 2, options: [line(10, 200)] });
      expect(combos).toHaveLength(0);

      await send(clientSocket2, 'owned-options', { ...zed, championId: 3, options: [] });
      expect(combos).toHaveLength(1);
      expect(combos[0]).toMatchObject({ type: 'skinLine', skinLineId: 10, autoApplied: true });

      // Un renvoi pour le meme champion ne rechange pas les skins de l'equipe.
      await send(clientSocket2, 'owned-options', { ...player(), championId: 2, options: [line(10, 200)] });
      expect(combos).toHaveLength(1);
    });

    it('lets the owner reroll the team without naming a theme', async () => {
      await send(clientSocket1, 'owned-options', { ...owner(), championId: 1, options: [line(10, 100)] });
      await send(clientSocket2, 'owned-options', { ...player(), championId: 2, options: [line(10, 200)] });
      combos.length = 0;

      await send(clientSocket1, 'request-group-reroll', owner());

      expect(combos).toHaveLength(1);
      expect(combos[0]).toMatchObject({ type: 'skinLine', skinLineId: 10, autoApplied: false });
      expect(combos[0].picks.map((p: any) => p.skinId)).toEqual([100, 200]);

      const refused = next(clientSocket2, 'error');
      clientSocket2.emit('request-group-reroll', player());
      expect((await refused).code).toBe('UNAUTHORIZED');
      expect(combos).toHaveLength(1);
    });

    it('shows a vote to recent apps, and as a suggestion to older ones', async () => {
      // Le proprietaire a la nouvelle app, l'autre joueur l'ancienne.
      const old = clientSocket1;
      clientSocket1 = Client(`http://localhost:${port}`, { forceNew: true, query: { clientVersion: 5 } });
      await send(clientSocket1, 'join-room', owner());
      old.disconnect();
      await send(clientSocket1, 'owned-options', { ...owner(), championId: 1, options: [line(10, 100)] });
      await send(clientSocket2, 'owned-options', { ...player(), championId: 2, options: [line(10, 200)] });
      const votes = (state: any) =>
        [member1Id, member2Id].map((id) => state.members.find((m: any) => m.id === id).vote);

      const suggestion = next(clientSocket2, 'color-suggestion-received');
      const voted = await send(clientSocket1, 'vote-theme', { ...owner(), skinLineId: 10 });
      expect(votes(voted)).toEqual([{ skinLineId: 10 }, undefined]);
      expect(await suggestion).toMatchObject({ memberId: member1Id, skinId: 100 });

      const suggested = await send(clientSocket2, 'suggest-color', { ...player(), skinId: 200, chromaId: 0 });
      expect(votes(suggested)).toEqual([{ skinLineId: 10 }, { skinLineId: 10 }]);

      const withdrawn = await send(clientSocket1, 'vote-theme', owner());
      expect(votes(withdrawn)).toEqual([undefined, { skinLineId: 10 }]);

      // Personne ne vote a la place d'un autre.
      const refused = next(clientSocket1, 'error');
      clientSocket1.emit('vote-theme', { ...player(), memberToken: member1Token, skinLineId: 10 });
      expect((await refused).code).toBe('UNAUTHORIZED');
    });

    it('drops the themes of a player who changes champion', async () => {
      await send(clientSocket1, 'owned-options', { ...owner(), championId: 1, options: [line(10, 100)] });
      const before = await send(clientSocket2, 'owned-options', { ...player(), championId: 2, options: [line(10, 200)] });
      expect(before.synergy.skinLines).toHaveLength(1);
      expect(before.activeSynergy).toMatchObject({ skinLineId: 10 });

      const after = await send(clientSocket2, 'update-selection', { ...player(), championId: 0, skinId: 0, chromaId: 0 });
      expect(after.synergy.skinLines).toHaveLength(0);
      expect(after.activeSynergy).toBeUndefined();
    });
  });

  describe('a player who loses the connection', () => {
    const connect = () =>
      Client(`http://localhost:${port}`, { forceNew: true, reconnection: false, query: { clientVersion: 4 } });
    const next = (socket: ClientSocket, event: string) =>
      new Promise<any>((resolve) => socket.once(event, resolve));
    const player2 = (state: any) => state.members.find((m: any) => m.id === member2Id);

    beforeEach(async () => {
      clientSocket1 = connect();
      clientSocket2 = connect();
      const owner = next(clientSocket1, 'room-state');
      clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
      await owner;
      const joined = next(clientSocket1, 'room-state');
      clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
      expect(player2(await joined).away).toBe(false);
    });

    it('is shown as away until they come back', async () => {
      const lost = next(clientSocket1, 'room-state');
      clientSocket2.io.engine.close();
      expect(player2(await lost).away).toBe(true);

      const back = next(clientSocket1, 'room-state');
      clientSocket2 = connect();
      clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
      expect(player2(await back).away).toBe(false);
    });

    it('leaves at once when the app closes the connection itself', async () => {
      const left = next(clientSocket1, 'room-state');
      clientSocket2.disconnect();
      expect((await left).members.map((m: any) => m.id)).toEqual([member1Id]);
    });

    it('stays present when the old socket drops after the new one joined', async () => {
      const old = clientSocket2;
      const rejoined = next(clientSocket1, 'room-state');
      clientSocket2 = connect();
      clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
      await rejoined;

      const dropped = next(io.sockets.sockets.get(old.id!) as unknown as ClientSocket, 'disconnect');
      old.disconnect();
      await dropped;

      expect(RoomService.getInstance().getRoom(roomId)!.disconnectedMembers.size).toBe(0);
    });
  });

  describe('room invitations', () => {
    // Nouveaux joueurs a chaque test : la limite de 10 s par ami survit d'un
    // test a l'autre.
    let round = 0;
    const puuid = (name: string) => `puuid-${name}-${String(round).padStart(20, '0')}`;
    let strangerSocket: ClientSocket;

    const next = (socket: ClientSocket, event: string) =>
      new Promise<any>((resolve) => socket.once(event, resolve));

    async function identify(name: string, friends: string[]) {
      const socket = Client(`http://localhost:${port}`, { forceNew: true });
      const confirmed = next(socket, 'identity-confirmed');
      socket.emit('identify', { puuid: puuid(name), summonerName: name, friends: friends.map(puuid) });
      await confirmed;
      return socket;
    }

    /** Le proprietaire invite un ami ; un troisieme joueur regarde. */
    beforeEach(async () => {
      round++;
      clientSocket1 = await identify('inviter', ['friend', 'stranger']);
      clientSocket2 = await identify('friend', ['inviter']);
      strangerSocket = await identify('stranger', ['inviter']);

      const received = next(clientSocket2, 'room-invite-received');
      clientSocket1.emit('send-room-invite', { targetPuuid: puuid('friend'), roomCode });
      expect((await received).roomCode).toBe(roomCode);
    });

    afterEach(() => strangerSocket.disconnect());

    it('tells the inviter when the invited friend declines, and nobody else can', async () => {
      const declined: string[] = [];
      clientSocket1.on('invite-declined', ({ targetPuuid }) => declined.push(targetPuuid));

      strangerSocket.emit('decline-room-invite', { fromPuuid: puuid('inviter') });
      const answer = next(clientSocket1, 'invite-declined');
      clientSocket2.emit('decline-room-invite', { fromPuuid: puuid('inviter') });
      await answer;

      expect(declined).toEqual([puuid('friend')]);
    });

    it('lets two players of the same League lobby invite each other without being friends', async () => {
      const lobby = { puuids: [puuid('friend'), puuid('stranger')] };
      const answer = (event: string) => next(strangerSocket, event);
      const invite = () =>
        strangerSocket.emit('send-room-invite', { targetPuuid: puuid('friend'), roomCode });

      // Un seul le dit : il ne voit personne, et ne peut inviter personne.
      let mates = answer('lobby-mates');
      strangerSocket.emit('lobby-members', lobby);
      expect((await mates).mates).toEqual([]);
      const refused = answer('invite-failed');
      invite();
      expect((await refused).reason).toBe('not_friend');

      mates = answer('lobby-mates');
      clientSocket2.emit('lobby-members', lobby);
      expect((await mates).mates).toEqual([{ puuid: puuid('friend'), summonerName: 'friend' }]);
      const sent = answer('invite-sent');
      invite();
      expect((await sent).targetPuuid).toBe(puuid('friend'));

      mates = answer('lobby-mates');
      clientSocket2.disconnect();
      expect((await mates).mates).toEqual([]);
    });

    it('tells the invited friend when the room closes', async () => {
      const closed = next(clientSocket2, 'room-invite-closed');
      const auth = { roomId, memberId: member1Id, memberToken: member1Token };
      clientSocket1.emit('join-room', auth);
      clientSocket1.emit('leave-room', { roomId, memberId: member2Id, memberToken: member2Token });
      clientSocket1.emit('leave-room', auth);

      expect((await closed).roomCode).toBe(roomCode);
    });
  });

  describe('send-room-invite already_in_room check', () => {
    // Regression: the previous implementation compared Member.id (a random UUID
    // generated per room membership) against targetPuuid and never matched,
    // so users could be spammed with invites for rooms they were already in.
    // The fix resolves the target's current socket via the presence manager
    // and checks whether that socket is registered as a member of this room.

    it('should emit invite-failed with reason "already_in_room" when the invitee is already in the invited room', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // inviter (owner)
      clientSocket2 = Client(clientAddress, { forceNew: true }); // target (already in room)

      // Distinct PUUIDs long enough to pass the server's length validation.
      const inviterPuuid = 'puuid-inviter-00000000000000000000';
      const targetPuuid = 'puuid-target-000000000000000000000';

      let connectedClients = 0;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients < 2) return;

        // Identify both sockets so invites are routable, and mark them as
        // mutual friends so the check at step 2 passes.
        clientSocket1.emit('identify', {
          puuid: inviterPuuid,
          summonerName: 'Inviter',
          friends: [targetPuuid],
        });
        clientSocket2.emit('identify', {
          puuid: targetPuuid,
          summonerName: 'Target',
          friends: [inviterPuuid],
        });

        // Have both sockets join the room so socketToMember is populated.
        clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
        clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      clientSocket1.on('invite-failed', (payload) => {
        try {
          expect(payload.reason).toBe('already_in_room');
          done();
        } catch (error) {
          done(error);
        }
      });

      // Trigger the invite after the joins are processed.
      setTimeout(() => {
        clientSocket1.emit('send-room-invite', {
          targetPuuid,
          roomCode,
        });
      }, 500);
    });

    it('should emit invite-sent when the invitee is online but not in the invited room', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // inviter (owner)
      clientSocket2 = Client(clientAddress, { forceNew: true }); // target (online, no room)

      const inviterPuuid = 'puuid-inviter-11111111111111111111';
      const targetPuuid = 'puuid-target-111111111111111111111';

      let connectedClients = 0;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients < 2) return;

        clientSocket1.emit('identify', {
          puuid: inviterPuuid,
          summonerName: 'Inviter',
          friends: [targetPuuid],
        });
        clientSocket2.emit('identify', {
          puuid: targetPuuid,
          summonerName: 'Target',
          friends: [inviterPuuid],
        });

        // Only the inviter joins the room; the target stays outside.
        clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      clientSocket1.on('invite-failed', (payload) => {
        done(new Error(`Unexpected invite-failed: ${payload.reason}`));
      });

      clientSocket1.on('invite-sent', (payload) => {
        try {
          expect(payload.targetPuuid).toBe(targetPuuid);
          done();
        } catch (error) {
          done(error);
        }
      });

      setTimeout(() => {
        clientSocket1.emit('send-room-invite', {
          targetPuuid,
          roomCode,
        });
      }, 500);
    });
  });

  it('accepts the WebSocket of the installed app (file://), not that of a website', async () => {
    const connect = (origin: string) =>
      new Promise<boolean>((resolve) => {
        clientSocket1 = Client(`http://localhost:${port}`, {
          forceNew: true,
          reconnection: false,
          transports: ['websocket'],
          extraHeaders: { origin },
        });
        clientSocket1.on('connect', () => resolve(true));
        clientSocket1.on('connect_error', () => resolve(false));
      });

    expect(await connect('file://')).toBe(true);
    clientSocket1.disconnect();
    expect(await connect('https://example.com')).toBe(false);
  });

  describe('REST error codes', () => {
    const join = (code: string, name: string) =>
      request(httpServer).post('/rooms/join').send({ code, name });

    it('gives every refused join its own code', async () => {
      const roomService = RoomService.getInstance();
      const room = roomService.getRoom(roomId)!;

      const wrong = await join('ZZZZZZZZ', 'Someone');
      expect([wrong.status, wrong.body.code]).toEqual([404, 'ROOM_NOT_FOUND']);

      roomService.kickMember(room, member2Id);
      const banned = await join(roomCode, 'Player2');
      expect([banned.status, banned.body.code]).toEqual([403, 'BANNED']);

      for (const name of ['A', 'B', 'C', 'D']) await join(roomCode, name);
      const full = await join(roomCode, 'E');
      expect([full.status, full.body.code]).toEqual([403, 'ROOM_FULL']);
    });
  });

  describe('kick-member', () => {
    it('stays silent when the target has already left', async () => {
      clientSocket1 = Client(`http://localhost:${port}`, { forceNew: true });
      const errors: unknown[] = [];
      clientSocket1.on('error', (e) => errors.push(e));
      const nextState = () =>
        new Promise<any>((resolve) => clientSocket1.once('room-state', resolve));

      const auth = { roomId, memberId: member1Id, memberToken: member1Token };
      const joined = nextState();
      clientSocket1.emit('join-room', auth);
      await joined;

      // La reponse a l'evenement suivant prouve que le kick a deja ete traite.
      const after = nextState();
      clientSocket1.emit('kick-member', { ...auth, targetMemberId: 'already-gone' });
      clientSocket1.emit('set-skin-lock', { ...auth, locked: true });

      expect((await after).ownerId).toBe(member1Id);
      expect(errors).toEqual([]);
    });

    it('disconnects the kicked member with reason "kicked" and broadcasts the new room-state to the rest', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // owner
      clientSocket2 = Client(clientAddress, { forceNew: true }); // target

      let connectedClients = 0;
      let kickSent = false;
      let player2Closed = false;
      let ownerSawNewState = false;

      const tryDone = () => {
        if (player2Closed && ownerSawNewState) done();
      };

      const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
          clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
          clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      clientSocket2.on('room-closed', (payload) => {
        if (!kickSent) return; // ignore unrelated emissions
        try {
          expect(payload.reason).toBe('kicked');
          player2Closed = true;
          tryDone();
        } catch (error) {
          done(error);
        }
      });

      clientSocket1.on('room-state', (payload) => {
        if (!kickSent) return;
        try {
          // After the kick, only the owner should remain.
          expect(payload.members.length).toBe(1);
          expect(payload.members[0].id).toBe(member1Id);
          ownerSawNewState = true;
          tryDone();
        } catch (error) {
          done(error);
        }
      });

      setTimeout(() => {
        kickSent = true;
        clientSocket1.emit('kick-member', {
          roomId,
          memberId: member1Id,
          memberToken: member1Token,
          targetMemberId: member2Id,
        });
      }, 500);
    }, 10000);

    it('rejects kick-member from a non-owner with UNAUTHORIZED', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // owner
      clientSocket2 = Client(clientAddress, { forceNew: true }); // attacker

      let connectedClients = 0;
      let kickSent = false;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
          clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
          clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      clientSocket2.on('error', (payload) => {
        if (!kickSent) return;
        try {
          expect(payload.code).toBe('UNAUTHORIZED');
          done();
        } catch (error) {
          done(error);
        }
      });

      setTimeout(() => {
        kickSent = true;
        // Player2 (non-owner) tries to kick the owner.
        clientSocket2.emit('kick-member', {
          roomId,
          memberId: member2Id,
          memberToken: member2Token,
          targetMemberId: member1Id,
        });
      }, 500);
    }, 10000);
  });

  describe('owner transfer on owner leave', () => {
    it('keeps the room open and broadcasts a new ownerId when the owner leaves with members remaining', (done) => {
      const clientAddress = `http://localhost:${port}`;
      clientSocket1 = Client(clientAddress, { forceNew: true }); // owner
      clientSocket2 = Client(clientAddress, { forceNew: true }); // future owner

      let connectedClients = 0;
      let leaveSent = false;

      const onConnect = () => {
        connectedClients++;
        if (connectedClients === 2) {
          clientSocket1.emit('join-room', { roomId, memberId: member1Id, memberToken: member1Token });
          clientSocket2.emit('join-room', { roomId, memberId: member2Id, memberToken: member2Token });
        }
      };

      clientSocket1.on('connect', onConnect);
      clientSocket2.on('connect', onConnect);

      clientSocket2.on('room-closed', () => {
        // The remaining member must NOT see the room closed when ownership
        // transfers — that's the entire point of this test.
        if (leaveSent) done(new Error('Room was closed instead of transferring ownership'));
      });

      clientSocket2.on('room-state', (payload) => {
        if (!leaveSent) return;
        try {
          // Player2 should now be the owner; player1 has been removed.
          expect(payload.ownerId).toBe(member2Id);
          expect(payload.members.length).toBe(1);
          expect(payload.members[0].id).toBe(member2Id);
          done();
        } catch (error) {
          done(error);
        }
      });

      setTimeout(() => {
        leaveSent = true;
        clientSocket1.emit('leave-room', {
          roomId,
          memberId: member1Id,
          memberToken: member1Token,
        });
      }, 500);
    }, 10000);
  });

});
