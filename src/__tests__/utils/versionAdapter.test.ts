import { createRoomStatePayload } from "../../utils/versionAdapter";
import type { EventVersion } from "../../types";

describe("createRoomStatePayload", () => {
  const data = {
    id: "room",
    code: "ABCDEFGH",
    ownerId: "m1",
    members: [
      {
        id: "m1",
        name: "Nano",
        championId: 103,
        championAlias: "Ahri",
        skinId: 103001,
        chromaId: 0,
        isReady: true,
        lockedSkin: true,
        away: true,
      },
    ],
  };

  // Chaque version ne recoit que les champs qu'elle connait.
  it.each<[EventVersion, string[]]>([
    [4, ["lockedSkin", "away"]],
    [3, ["lockedSkin"]],
    [2, []],
    [1, []],
  ])("sends v%i clients only the fields they know", (version, expected) => {
    const [member] = createRoomStatePayload(data, version).members;
    const extras = ["lockedSkin", "away"].filter((key) => key in member);
    expect(extras).toEqual(expected);
  });
});
