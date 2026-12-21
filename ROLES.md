# Werewolf Bot — Role Compendium

_Generated 2026-12-20 from the executable registries: `src/engine/roles.js` (ROLES), `src/social/help.js` (ROLE_CARDS), `src/social/roleDescriptions.js` (ROLE_DETAILS), `src/runtime/game.js` (ABILITIES), `src/engine/wincheck.js` (win rules). If code and this document disagree, the code is authoritative — regenerate from the tables above._

Every secret identity in the game is DB-only. Discord only ever sees the three public state roles: **@Werewolf Player** (the opt-in ping role toggled on the lobby card), **@Alive**, **@Dead**. Secret rooms are private threads under `#village-square`: `#wolf-den`, `#mason-lodge` (only when 2+ Masons are dealt), `#graveyard`.

## 1. Teams, alignments and who is who

| Team | Group | Wins when | Roles |
|---|---|---|---|
| Wolf Team | §4.1 | Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves; a living Traitor Wolf is excluded from parity | Wolf, Wolf Cub, Collaborator, Wolf Shaman (Framer), Wolf Seer (Bloodhound), Nightmare Wolf, Alpha Wolf, Silencer Wolf, Forger Wolf, Shadow Wolf |
| Village Team | §4.2 | 0 living Wolves (Traitor Wolf included). A living Collaborator alone does not keep the game going | Seer, Detective, Doctor, Witch, Trapper, Shaman, Mason, Psychic, Mayor, Assassin, Necromancer, Drunk, Apprentice, Villager, Arsonist, Jesus, Monster Hunter, Martyr |
| Neutral / solo | §4.3 | Solo conditions (see each role) | Traitor Wolf, Insurance Fraudster |

Three orthogonal flags drive almost every interaction:
- **wolfTeam** — counts toward wolf parity and wins with the Wolves. Collaborator: yes. Traitor Wolf: yes for den/maul, but excluded from wolf-win parity while alive.
- **denAccess** — shares `#wolf-den` and the pack maul vote: every wolf role except Collaborator (unless the admin enables `collaboratorDenAccess`), plus Traitor Wolf.
- **detectsAsWolf** — what Seer (Inspect) and Detective (Investigate) see, and what Wolf Seer (Sniff) reports as "detects as Wolf". Collaborator reads **Not a Wolf**; Traitor Wolf reads **Wolf** before betrayal and **Not a Wolf** after; Monster Hunter reads **Wolf** to Seer, Detective and Apprentice Seer (Wolf Seer sniff returns his exact role, Monster Hunter). All three actions are used from the `/act` panel.

## 2. Win-condition evaluation (§8.1)

Evaluated after every death event (dawn resolution, day hanging, instant assassinate), in this priority order:
1. **Insurance Fraudster instant win** — the Insurance Fraudster wins when hanged on the Day after their privately rolled 1d4 Night (1-4); hanging only, and the cause must be hanging (mode `instant`/`shared`; `off` disables it).
2. **Mutual destruction** — 0 players alive → Draw.
3. **Traitor Wolf solo win** — Traitor Wolf is alive and every other Wolf is dead (the pack cannot win while Traitor Wolf lives).
4. **Village win** — 0 living wolves, White included. A living Collaborator alone does not block it.
5. **Wolf Team win** — living wolf-team members (Collaborator included; Traitor Wolf excluded while alive) >= living non-Wolves.

## 3. Role index

| Role | id | Team | Alignment | Den | Detects as Wolf | Apprentice-eligible | Kill power | Ability |
|---|---|---|---|---|---|---|---|---|
| Wolf | `wolf` | Wolf Team (§4.1) | wolf | yes | yes | no | yes | maul |
| Wolf Cub | `wolf-cub` | Wolf Team (§4.1) | wolf | yes | yes | no | yes | maul |
| Collaborator | `collaborator` | Wolf Team (§4.1) | wolf | no | no | no | no | passive |
| Wolf Shaman (Framer) | `wolf-shaman` | Wolf Team (§4.1) | wolf | yes | yes | no | no | maul, frame |
| Wolf Seer (Bloodhound) | `wolf-seer` | Wolf Team (§4.1) | wolf | yes | yes | no | no | maul, sniff |
| Nightmare Wolf | `nightmare-wolf` | Wolf Team (§4.1) | wolf | yes | yes | no | no | maul, haunt |
| Alpha Wolf | `alpha-wolf` | Wolf Team (§4.1) | wolf | yes | yes | no | yes | maul, infect |
| Silencer Wolf | `silencer-wolf` | Wolf Team (§4.1) | wolf | yes | yes | no | no | maul, silence |
| Forger Wolf | `forger-wolf` | Wolf Team (§4.1) | wolf | yes | yes | no | no | maul, forge |
| Shadow Wolf | `shadow-wolf` | Wolf Team (§4.1) | wolf | yes | yes | no | no | maul, eclipse |
| Traitor Wolf | `white-werewolf` | Neutral / Chaos (§4.3) | solo | yes | yes | no | yes | maul, betray |
| Seer | `seer` | Village Team (§4.2) | village | no | no | yes | no | inspect |
| Detective | `detective` | Village Team (§4.2) | village | no | no | yes | no | investigate |
| Doctor | `doctor` | Village Team (§4.2) | village | no | no | yes | no | heal |
| Witch | `witch` | Village Team (§4.2) | village | no | no | yes | yes | witch |
| Trapper | `trapper` | Village Team (§4.2) | village | no | no | yes | yes | trap |
| Shaman | `shaman` | Village Team (§4.2) | village | no | no | yes | no | revive |
| Mason | `mason` | Village Team (§4.2) | village | no | no | no | no | passive |
| Psychic | `psychic` | Village Team (§4.2) | village | no | no | no | no | passive |
| Mayor | `mayor` | Village Team (§4.2) | village | no | no | yes | no | passive |
| Assassin | `assassin` | Village Team (§4.2) | village | no | no | no | yes | assassinate |
| Necromancer | `necromancer` | Village Team (§4.2) | village | no | no | yes | no | passive |
| Drunk | `drunk` | Village Team (§4.2) | village | no | no | no | no | passive |
| Apprentice | `apprentice` | Village Team (§4.2) | village | no | no | no | no | passive |
| Villager | `villager` | Village Team (§4.2) | village | no | no | no | no | passive |
| Arsonist | `arsonist` | Village Team (§4.2) | village | no | no | no | yes | douse |
| Jesus | `jesus` | Village Team (§4.2) | village | no | no | no | no | resurrect, heal |
| Monster Hunter | `monster-hunter` | Village Team (§4.2) | village | no | yes | no | yes | predict, taunt |
| Martyr | `martyr` | Village Team (§4.2) | village | no | no | no | no | martyr |
| Insurance Fraudster | `tanner` | Neutral / Chaos (§4.3) | solo | no | no | no | no | passive |

## 4. Role details

### §4.1 Wolf Team (Evil)

#### Wolf (`wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves. A living Traitor Wolf is excluded from parity.

**Command syntax:** Action panel: Maul - pick 1 living player from the menu, or choose Kill no one. One pack vote per night in #wolf-den, and the live tally is posted there so the pack can see who voted for whom. After a Wolf Cub dies the next night the pack may pick 2 players for one maul.

**Edge notes:** No pack vote means no maul. Repeating maul the same night replaces the pending vote instead of adding a target, and two targets are refused ("needs 1 target(s)") unless the cub bonus is armed. You cannot target yourself, a dead player, or the same player twice. The vote locks at the dawn lockout window (dawnLockoutMin, default 30 minutes before Night Start).

#### Wolf Cub (`wolf-cub`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Maul - the same pack vote as any wolf; the pack picks 2 players only on the night after the cub dies.

**Edge notes:** When the cub is killed the pack may maul two targets on the NEXT night only: the runtime arms cubBonusArmed once and clears it after use. The resolver reads the second victim from the payload, so pass both players in one maul call rather than two calls.

**Registry note:** §4.1: when killed, pack gets 2 maul targets next night only.

#### Collaborator (`collaborator`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).
- Default config: `{"denAccess": false}`

**Win condition:** Wins with the Wolf Team, but a living Collaborator alone does not keep the game going (the Village win check skips it).

**Command syntax:** Passive - no night action. Use /myrole to see which players are Wolves.

**Edge notes:** Reads "Not a Wolf" to inspect and to a Wolf Seer sniff. No #wolf-den access by default; the setup toggle collaboratorDenAccess grants it. It already counts toward wolf parity and toward the Village win condition, so no promotion is needed.

**Registry note:** §4.1: knows wolves via /myrole, no #wolf-den by default, reads Not a Wolf.

#### Wolf Shaman (Framer) (`wolf-shaman`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Frame - `day or night` phase, 1 living player (sticky).

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** `/act` -> Frame, by day or night - pick 1 living player from the menu. A daytime pick arms the coming night. No per-game charge. To clear: `/act` Frame -> Remove frame (sentinel `frame:clear`).

**Edge notes:** The frame is sticky and persists across nights until the Framer switches target or removes it via `Remove frame` (`/act` Frame -> Remove frame; action sentinel `frame:clear`). It makes the target read as a Wolf to Seer Inspect and Detective Investigate, but it does not fool Wolf Seer Sniff (exact role). Framing an actual Wolf changes nothing about the result. The frame is not cleared if the Framer dies; only a living Framer can switch or remove it. Framing has no kill power of its own; the pack maul is the kill.

#### Wolf Seer (Bloodhound) (`wolf-seer`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Sniff — `night` phase, 1 living player.

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Sniff - pick 1 living player from the menu, one target per night.

**Edge notes:** Returns the target exact role (not just Wolf / Not a Wolf): framing and detection do not apply, so a Collaborator shows as Collaborator and a Monster Hunter shows as Monster Hunter. Intel only, no kill power. A Nightmare Wolf haunt on the Wolf Seer blocks the result for that night.

#### Nightmare Wolf (`nightmare-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Haunt — `night` phase, 1 living player, cooldown 2 nights.
- Default config: `{"cooldownNights": 1}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Haunt - pick 1 living player from the menu; roleblocks the target for that night, 1-night cooldown.

**Edge notes:** Cooldown is 1 night (the following night is skipped, usable every 2 nights): after a haunt on night N the next allowed night is N+2, so consecutive haunts are refused with "on cooldown (usable every 2 nights)". Repeating haunt in the same night replaces the target instead of burning the cooldown. Blocked abilities resolve with no result (for example "haunted - no result").

#### Alpha Wolf (`alpha-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Infect — `night` phase, 1 living player, once per game.
- Default config: `{"usesPerGame": 1, "doubleAgentMason": false}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Infect - pick 1 living player from the menu; once per game, replaces that night's pack maul.

**Edge notes:** The victim is converted to Wolf instead of dying; no heal or ward stops it — an armed trap cancels it and kills the Alpha. You cannot infect a Wolf or the Traitor Wolf, but a Collaborator can still be converted. Infecting a Mason turns them into a Wolf; by default they keep #mason-lodge as a double agent (the admin can turn on Revoke Mason on infect to remove lodge access). An infected Insurance Fraudster loses its neutral win. **Any infection attempt that fails to convert** - the Monster Hunter fighting it off, a haunt block on the Alpha, an invalid or dead target, or other failures - **resets/refunds the charge**, so the Alpha may attempt infection again later; only a successful conversion spends it. The existing trap behavior remains: an armed trap cancels the infection and kills the Alpha.

#### Silencer Wolf (`silencer-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Silence — `night` phase, 1 living player, cooldown 3 nights.
- Default config: `{"cooldownNights": 2}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Silence - pick 1 living player from the menu; one target per use, 2-night cooldown.

**Edge notes:** The target loses SendMessages in #village-square for the next Day and cannot /rumor, but keeps their hanging vote. Cooldown is 2 nights (the two following nights are skipped, usable every 3 nights): after a silence on night N the next allowed night is N+3. Repeating silence in the same night replaces the target instead of burning the cooldown.

#### Forger Wolf (`forger-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Forge — `night` phase, 1 living player, max 2/game (panel pick, then role name in the pop-up form).
- Default config: `{"chargesPerGame": 2, "mode": "replace"}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Forge - open `/act`, choose Forge, pick the player from the menu, then enter the role name in the pop-up form that opens (free text, max 100 characters). 2 uses per game; mechanics unchanged.

**Edge notes:** Mode "Replace Last Words" overwrites the victim last words if they are mauled that night; Forger mode instead hides the role as "Mangled Beyond Recognition". The third forge is refused with "has reached its limit (2/game)". Repeating the same night replaces the pending forge without spending a second charge. Flow in the panel: choose Forge, pick the player, then enter the role name in the pop-up form that opens (free text, max 100 characters).

#### Shadow Wolf (`shadow-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Eclipse — `day` phase, no target, once per game (Confirm).
- Default config: `{"usesPerGame": 1}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** Action panel: Eclipse - Day phase only, no target, press Confirm; once per game.

**Edge notes:** For the current Day the hanging poll goes anonymous and every living Wolf vote counts double. At night it is refused ("can only be used during the day phase") and the second use is refused (1/game). Effect lasts one Day only.

### §4.3 Traitor Wolf (Neutral, wolf-den access)

#### Traitor Wolf (`white-werewolf`)
Team **Neutral / Chaos (§4.3)** · alignment `solo` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- Action panel: Maul — `night` phase, 1 living player.
- Action panel: Betray — `night` phase, 1 living fellow Wolf, once per game from Night 2, optional.

**Win condition:** Solo win: every other Wolf is dead and Traitor Wolf is alive; the pack cannot win while Traitor Wolf lives.

**Command syntax:** Action panel: Maul with the pack (pick 1 living player, or Kill no one), plus optionally Action panel: Betray - pick 1 fellow Wolf from the menu, once per game from Night 2. You never have to betray.

**Edge notes:** Seer and Detective read Traitor Wolf as a Wolf before betrayal and Not a Wolf after. Shares #wolf-den and the maul vote, but is excluded from wolf parity, so the Wolves cannot win while the Traitor Wolf lives. Betray is optional, once per game from Night 2: it marks one fellow Wolf, who dies at dawn as a normal kill a Doctor heal or a triggered Witch ward can block; the charge is spent on the attempt. Cannot target self; cannot betray if the role is lost or Traitor Wolf has been infected. Role card (DM'd at start, spoiler-free): "You pass as a wolf, but you win alone once every other wolf is dead. From Night 2, once per game, you may betray one fellow wolf to die at dawn instead of mauling." with the instruction "/act - choose Maul or Betray".

**Registry note:** §4.3/§8.1 r5: detects as Wolf, excluded from wolf-win parity while alive.

### §4.2 Village Team (Good)

#### Seer (`seer`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- Action panel: Inspect — `night` phase, 1 living player.

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf; a lone Collaborator does not block the win.

**Command syntax:** Action panel: Inspect - pick 1 living player from the menu, one target per night.

**Edge notes:** Returns Wolf or Not a Wolf. A Collaborator reads Not a Wolf, a framed player reads Wolf, and Traitor Wolf reads Wolf before betrayal and Not a Wolf after; the Monster Hunter also reads as a Wolf. A haunt blocks the result for that night. Apprentice-eligible.

#### Detective (`detective`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- Action panel: Investigate — `night` phase, 3 distinct living players.

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Action panel: Investigate - pick 3 distinct living players from the menus, all three required, once per night.

**Edge notes:** Returns Yes only when at least one of the three detects as a Wolf, never which one. Traitor Wolf counts as a Wolf before betrayal and Not a Wolf after; the Monster Hunter also counts as a Wolf. Three distinct living players; you may include yourself. Apprentice-eligible.

#### Doctor (`doctor`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- Action panel: Heal — `night` phase, 1 living player.
- Default config: `{"repeatHealAllowed": false}`

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Action panel: Heal - pick 1 living player from the menu, one target per night.

**Edge notes:** Blocks the pack maul and Traitor Wolf betray on the target (step 5); it cannot stop an Alpha infection. Healing the same target on consecutive nights needs the doctorRepeatHeal toggle; without it the resolver ignores the repeat. Apprentice-eligible.

#### Witch (`witch`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: yes

**Abilities**
- Action panel: Witch Ward — `night` phase, 1 living player (never yourself); placing and moving the ward is free, one active ward at a time.
- Action panel: Witch Curse — `night` phase, 1 living player (never yourself); spends the Witch's single charge.

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Action panel: Witch - press the Ward or Curse button, then pick 1 living player (never yourself) from the menu. Ward places/moves the ward for free; Curse spends the charge.

**Edge notes:** The Witch has ONE charge total. It is spent only by casting a Curse or by a Ward that actually triggers; placing and moving the Ward is free (one active ward at a time, cannot target self, movable to a new living player on a later night). Curse: night action on a living player (not self) who dies at dawn — a magic kill a Doctor heal cannot stop (unblockable). Casting Curse spends the charge and removes the Witch's own active ward. Curse deaths hide the victim's role publicly (public label: Unknown (hidden by a curse)). Ward: protects the warded player from one night kill; it does not trigger or get consumed if the Doctor already stopped that kill, and cannot stop infection/conversion (the ward stays and the Witch is told nothing). When it saves someone from a night kill, the charge is spent and the ward is removed. Only the Witch is privately told the TRUE role of the player they cursed or ward-saved (for a cursed or ward-saved Monster Hunter, that true role is Monster Hunter - a village kill, unlike a wolf maul). After the charge is spent the Witch is vanilla. The Witch receives no notification of the pack's target; ward and curse are chosen proactively each night. Apprentice-eligible.

#### Trapper (`trapper`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: yes

**Abilities**
- Action panel: Trap — `night` phase, no target (Confirm), charges from config `trapperCharges`.
- Default config: `{"chargesPerGame": 1}`

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Action panel: Trap - no target; press Confirm to arm the trap on yourself.

**Edge notes:** Charges come from trapperCharges (default 1 per game); with none left the resolver logs "has no charges left". An armed trap negates the maul or infection and kills one random attacking wolf. A Witch curse ignores the trap. trap is the only ability that arms on yourself; the Detective may also name themselves when investigating.

**Registry note:** §5.2 st6: trap kills 1 random attacking wolf.

#### Shaman (`shaman`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- Action panel: Revive — `night` phase, 1 dead player, once per game.
- Default config: `{"revivesPerGame": 1}`

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Action panel: Revive - pick 1 dead player from the menu, once per game, night only.

**Edge notes:** The target must be dead ("is still alive" is refused) and returns at Morning Start. Reviving a mentor whose role was already inherited returns them as Villager. The second revive in a game is refused (1/game). Apprentice-eligible.

#### Mason (`mason`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Passive - no night action; #mason-lodge is created when two or more Masons are dealt.

**Edge notes:** Never spawns solo: pre-start validation refuses a single Mason (pairs or trios only). Alpha infection turns a Mason into a Wolf; by default they keep #mason-lodge as a double agent (the admin can turn on Revoke Mason on infect to remove lodge access). Reads Not a Wolf.

**Registry note:** §3.2/§4.2: spawn in pairs/trios, never solo.

#### Psychic (`psychic`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Passive - no night action; sanitized #wolf-den snippets arrive by DM.

**Edge notes:** Each snippet is stripped of names, mentions and emojis, then delivered after a random 15-45 minute delay so timing cannot be correlated with the den. The Psychic own den messages are never relayed.

#### Mayor (`mayor`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Passive - no night action; your hanging vote counts as 2.

**Edge notes:** The weight is applied by the poll builder while the Mayor lives. Ties still mean No Lynch, and the 2-vote minimum applies to the weighted total. Apprentice-eligible.

#### Assassin (`assassin`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: yes

**Abilities**
- Action panel: Assassinate — `any` phase, 1 living player, once per game.

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Action panel: Assassinate - pick 1 living player from the menu; the kill lands immediately in any phase, once per game, with no "Change it" undo.

**Edge notes:** Picking a target in the `/act` panel kills them immediately - any phase, day or night, no pending action and no "Change it" undo on the confirmation - and the Assassin becomes a Villager afterwards. It can trigger Arsonist retaliation or the Wolf Cub bonus, and it clears the victim pending action so their vote and night action never resolve. The second assassinate is refused (1/game).

**Registry note:** §4.2: instant kill, then becomes Villager.

#### Necromancer (`necromancer`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Passive - no night action; #graveyard read/write access while alive.

**Edge notes:** Access is a per-player channel overwrite granted at channel creation, so a living Necromancer can confer with @Dead players. Reads Not a Wolf. Apprentice-eligible.

#### Drunk (`drunk`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).
- Default config: `{"awakenNight": 3}`

**Win condition:** Eliminate every living Wolf (once awakened the Village win condition is unchanged).

**Command syntax:** Passive - no night action; you are shown as Villager until the awaken night.

**Edge notes:** On night drunkAwakenNight (default 3) the resolver converts you to the first free role from the drunk pool (seer, detective, doctor, witch, trapper, shaman, psychic, mayor, necromancer, mason, `tanner` (Insurance Fraudster), arsonist); with no free role you stay Villager. The pick is deterministic, not random.

#### Apprentice (`apprentice`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Inherits the mentor win condition when the promotion happens.

**Command syntax:** Passive - no night action; you inherit the mentor role when the mentor dies permanently.

**Edge notes:** Requires the mentor role to be in play. The promotion happens in the resolver after the death, the mentor counts as replaced, and a later revive returns the mentor as Villager. You are notified ephemerally when the role changes hands.

**Registry note:** §4.2: inherits mentor role on permanent mentor death.

#### Villager (`villager`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** No night action - vote in the Day hanging poll.

**Edge notes:** The leader needs at least 2 weighted votes or nobody hangs ("min-threshold"), and a tie for first place means No Lynch. A Silencer Wolf can stop you posting in #village-square but never your vote.

#### Arsonist (`arsonist`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: yes

**Abilities**
- Action panel: Douse — usable by day or night while alive, 1 living player (a day-time douse arms the coming night).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf. A death that takes every remaining player down can end in a Draw.

**Command syntax:** Action panel: Douse - pick 1 living player from the menu; one target, usable by day or by night while alive (a day-time douse arms the coming night).

**Edge notes:** The Arsonist keeps only one doused target at a time; a later douse overwrites the previous one. When the Arsonist dies, the living doused target dies too. With no douse, or a dead target, there is no retaliation.

#### Jesus (`jesus`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive resurrection; gains a night heal after returning.
- Action panel: Heal — `night` phase, 1 living player.

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf.

**Command syntax:** Passive while dead. Once you have risen, open `/act` each night, choose Heal, and pick one other living player from the menu.

**Edge notes:** If you are killed, you rise again at the dawn three nights later. After returning you can heal one other living player each night like a Doctor (never yourself); a heal blocks the pack maul and betrayal on the target; it cannot stop an Alpha infection. Until you rise you have no night action.

#### Monster Hunter (`monster-hunter`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: yes · apprentice-eligible: no · kill power: yes (hound strike)

**Abilities**
- Action panel: Predict — `night` phase, 1 living player, each night.
- `/taunt text:<message>` - day or night while alive, unlimited, 2,000-character limit only

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf. Wins with the Village; not a wolf-team member and has no #wolf-den access.

**Command syntax:** Action panel: Predict - open `/act`, choose Predict, and pick who the pack will maul from the menu each night; `/taunt text:<message>` to post an anonymous taunt to the wolf den as **The Hunter:** <message>.

**Edge notes:** **Detects as Wolf** (glamour) to Seer Inspect, Detective Investigate, and Apprentice Seer; Wolf Seer Sniff returns the exact role **Monster Hunter**; Witch feedback sees the true role. **Immune to wolf attacks and infection:** he can be selected by the pack maul (including a Wolf Cub double maul) and Alpha infection, but a maul fails and he lives - the wolf den sees `Your target fought off the kill.` - and an infection fails, he is not turned - the wolf den sees `Your target fought off the infection — they cannot be turned.` - and the Alpha's infection charge is restored (a failed infection resets the charge). Traitor Wolf betray cannot target him; traps do not affect him. **Only village kills remove him:** day hang, Witch curse, Assassin instant kill, and Arsonist retaliation. If killed, the Hunt stops immediately: no posthumous hounds, and if killed by a village role earlier the same night the hounds do not land at that dawn. Death reveals Monster Hunter; no dying curse. **Prediction:** predict in the `/act` panel (Predict) the pack's original consensus maul target; it counts even if a heal/ward stops that kill or a trap kills a wolf, while an infection night resets the streak instead. Correct prediction #1 in a row: the Hunter privately gets `You have their trail. (1/2).` and the wolf den sees `The Hunter has your trail. (1/2).` Correct prediction #2 in a row: the wolf den sees `The Hunter has your trail. (2/2). The hounds are loose.`, the Hunter privately gets `You have their trail. (2/2). The hounds are loose.`, and one random living wolf - any living den-access Wolf, including Traitor Wolf and infected converts; Collaborator excluded - dies at that dawn; the hound kill is unblockable, resolves before win checking, and after it lands the streak resets to 0. A wrong prediction, skipped prediction, infection night, or being haunted resets the streak to 0; the living Hunter is privately told `The trail goes cold. (0/2).` (no wolf-chat reset post). A dead Hunter gets no trail messages and no hound strike. **Taunt:** `/taunt <message>` sends an anonymous taunt to the wolf den posted exactly as `**The Hunter:** <message>`; unlimited uses (no per-night or per-game cap), works by day or night while alive, mentions/@everyone/@here are stripped, Discord's 2,000-character limit only, no presets, and no wolf-den read access is needed. Selectable in custom setups (`/game start roles:...`) like other roles.

#### Martyr (`martyr`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities**
- Action panel: Martyr — `night` phase, no target, once per game (Confirm to activate).

**Win condition:** Eliminate every living Wolf, including a living Traitor Wolf. Wins with the Village; detects normally (not as Wolf) and has no #wolf-den access.

**Command syntax:** Action panel: Martyr - press Confirm during night to activate; no target. This is a no-target self-sacrifice confirmation - the Martyr does not kill anyone or choose a target.

**Edge notes:** One charge per game. You redirect the Wolf pack's maul that night to yourself: all pack maul target(s) that night instead hit the Martyr, and the original target(s) are spared and privately told `You were spared last night — the Martyr took the killing blow meant for you.` The charge is spent on activation even if the wolves do not maul anyone. Does **not** redirect Alpha infection (or Traitor Wolf betray); only the pack maul. If haunt-blocked, the activation fails (charge still spent) and no redirect happens. The redirected maul resolves against the Martyr normally: a Doctor heal or triggered Witch ward can save him; otherwise he dies with the maul and his role reveals as Martyr.

### §4.3 Neutral / Chaos

#### Insurance Fraudster (`tanner`)
Team **Neutral / Chaos (§4.3)** · alignment `solo` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).
- Default config: `{"mode": "instant"}`

**Win condition:** Solo win only when hanged on the Day after their privately rolled 1d4 Night (Night 1-4) — the hanging when the game night number equals the roll (rule 1 of the win check).

**Command syntax:** Passive - no night action; talk the village into hanging you on the right Day.

**Edge notes:** At game start the Insurance Fraudster privately rolls 1d4 (Night 1-4); only they are told the result in their role card. They win ONLY if the village hangs them on the Day after their rolled Night (the hanging when the game night number equals the roll); the cause must be hanging. Dying at night (maul, curse, assassin, etc.) never wins, and being hanged on any other Day never wins. The admin can switch between solo and shared win ("off" disables the rule). An Alpha infection strips the neutral win.

## 5. Ability reference table

| Ability | Who can use it | Phase | Target | Limits | Notes |
|---|---|---|---|---|---|
| `maul` | any den-access role (pack killers) | night | 1 living player | — | Pack vote in #wolf-den; live tally edited there; repeating replaces the pending vote; locked by the dawn lockout window; Wolf Cub allows 2 targets on the next night only |
| `infect` | Alpha Wolf | night | 1 living player | 1/game, refunded on any failed conversion | Turns the victim into a Wolf at dawn instead of killing them; once per game - any failed infection (Monster Hunter resistance, haunt, invalid/dead target) resets the charge |
| `frame` | Wolf Shaman (Framer) | day or night | 1 living player | — | Sticky: victim detects as Wolf to Seer Inspect and Detective Investigate until switched or removed via `Remove frame`; a daytime pick arms the coming night; does not fool Wolf Seer Sniff; not cleared if the Framer dies |
| `sniff` | Wolf Seer (Bloodhound) | night | 1 living player | — | Answer delivered privately at dawn |
| `haunt` | Nightmare Wolf | night | 1 living player | cooldown 2 nights | Victim's night action does nothing tonight (also blocks silencer/forger/arsonist/assassin) |
| `silence` | Silencer Wolf | night | 1 living player | cooldown 3 nights | Victim cannot speak in #village-square tomorrow; also silence-locks the Silencer role |
| `forge` | Forger Wolf | night | 1 living player | max 2/game | Picked in the `/act` panel, then the role name is entered in the pop-up form (free text, max 100 characters); forged role/last words shown on death; default mode replace, 2 charges/game |
| `eclipse` | Shadow Wolf | day | no target | 1/game | Wolf votes count double in today's hanging, ballot becomes anonymous |
| `betray` | Traitor Wolf | night | 1 living fellow Wolf | once per game from Night 2, optional | Marks one fellow Wolf to die at dawn as a normal kill (may keep mauling instead); cannot target self; refused if role lost or infected; a heal or a triggered ward blocks it, and the charge is spent on the attempt |
| `inspect` | Seer | night | 1 living player | — | Answer at dawn: Wolf / Not a Wolf (Collaborator reads Not a Wolf; Traitor Wolf reads Wolf before betrayal, Not a Wolf after) |
| `investigate` | Detective | night | 3 distinct living players | — | Yes only if at least one of the three detects as Wolf; never which |
| `heal` | Doctor, Jesus (after returning) | night | 1 living player | — | Blocks the wolf kill; consecutive heal on the same target refused unless doctorRepeatHeal |
| `witch` | Witch | night | 1 living player | ward free / curse spends charge | Panel Ward button (free placement/move, never self, one active ward) or Curse button (unblockable magic kill, role hidden publicly as Unknown (hidden by a curse)); one charge total, spent by a curse or a triggered ward; only the Witch learns the true role |
| `trap` | Trapper | night | no target | config `trapperCharges` | Armed on yourself; kills 1 random attacking Wolf |
| `revive` | Shaman | night | 1 dead player | 1/game | Returns a dead player at the next morning (restores @Alive, removes @Dead, removes #graveyard) |
| `assassinate` | Assassin | any | 1 living player | 1/game | Instant kill the moment the target is picked in the `/act` panel (any phase, no "Change it" undo); then the Assassin becomes a plain Villager |
| `douse` | Arsonist | night + day | 1 living player | day or night | One doused target at a time; when the Arsonist dies, that living target dies too |
| `resurrect` | Jesus (passive) | dawn | self | once when killed | Rises at the dawn three nights after death; then gains a Doctor-style heal each night |
| `predict` | Monster Hunter | night | 1 living player | each night | Predicts the pack's original consensus maul target (even if a heal/ward stops that kill or a trap kills a wolf; an infection night resets the streak). Picked in the `/act` panel (Predict) |
| `martyr` | Martyr | night | no target | 1/game, spent on activation | Redirects that night's pack maul to the Martyr (not infection or betray); original target(s) are spared and privately told. A heal/ward on the Martyr can still save him; a haunt-blocked activation still spends the charge with no redirect |
| `/taunt` | Monster Hunter | day or night | text (2,000 chars) | unlimited while alive | Posts anonymously in #wolf-den as **The Hunter:** <message>; mentions stripped; no #wolf-den read access needed |

## 6. Setup, validation and auto-balance (§3.2)

- Minimum **4 players** in the lobby (`MIN_PLAYERS`).
- At least **1 wolf-aligned killer** (a den-access role) must be in the setup.
- **Masons never spawn solo** — a single Mason is refused; pairs or trios only, and `#mason-lodge` is created only when 2+ Masons are dealt.
- An **Apprentice** requires its mentor role in play; the mentor counts as replaced when the Apprentice inherits.
- Auto-scale brackets use **weighted RNG**: the bracket fixes the team/quota contract and each slot draws from a weighted role pool (`ROLE_WEIGHTS` in `src/engine/autobalance.js`; higher weight = more likely, stronger/swingy roles carry lower weight, Villagers baseline). 4–7 players → 1 Wolf + 1 Info + 1 Protective + Villagers; 8–10 → 2 wolf-aligned (core killer + specialist), 2 Info (Seer+Detective), 1–2 Protective, 0–1 Neutral (Insurance Fraudster/Arsonist/Villager slot at 9–10) + weighted utility fill; 11–13 → 3 wolf-aligned (one Alpha/Nightmare/Shadow anchor), 2 info-flex (Seer/Detective anchor plus Detective/Psychic/Apprentice), core + expanded Protective (Doctor/Witch/Trapper/Shaman/Martyr), Masons pair + weighted utility fill; 14+ → ~22–25% wolf-aligned with Traitor Wolf replacing one Wolf slot, 2 info-flex, core + expanded Protective, Masons pair (30% trio roll), weighted neutral slot + utility fill. Every game with fill slots gets at least one plain Villager; Necromancer is deliberately weighted common (`necromancer: 75`), while swingy roles (Assassin, Drunk, Jesus) are rare. Weights can be overridden with `autoBalance(N, { weights, rng })`; role assignment to seats is shuffled after the roster is drawn.
- Admin overrides (`/game start roles:...`) can force any lineup that passes the validation above.

## 7. Commands (GUI-only `/act` surface: 10 commands)

Role powers are reached only through the interactive action panel: bare `/act` has no slash options and opens your role-tailored panel (the same panel `/myrole` attaches), and picks use select menus, buttons and Confirm - there is no typed fallback. Detective picks 3 players, Wolf Cub picks up to 2, Witch uses Ward/Curse buttons then a target, Trap/Eclipse/Martyr use Confirm, the pack can choose Kill no one, and multi-power roles switch abilities with buttons; games over 25 players use the panel's page controls. The panel works in DMs and server chat, and small-print subtext reminder footers read "-# Use /act to open the actions menu | /help for more information about the game. Works in DMs and chat." The Forger picks a player in the panel, then enters the role name in the pop-up form (free text, max 100 characters). Admin commands: `/game`, `/config`, `/phase`, `/close`. Player social/info: `/help [role]`, `/myrole`, `/rumor`, `/lastwords`. Monster Hunter: panel Predict each night, plus `/taunt text:<message>` (unlimited while alive, day or night) - the one remaining typed command. The full surface is 10 commands: /game, /phase, /close, /act, /taunt, /rumor, /lastwords, /help, /myrole, /config. `/help role:<name>` autocomplete lists the display role names (for example `Traitor Wolf`, `Forger Wolf`, `Insurance Fraudster`) while storing the role id as the option value; typing a display name also resolves.

Role cards are DM'd spoiler-free at game start (briefs in `src/social/briefs.js`; the detail stays in `/help`). If a player's DMs are closed and the card cannot be delivered, the bot posts a public count-only notice in `#village-square` telling affected players to run `/myrole`, which re-sends the same card privately with the same `/act` panel attached; no names or roles are exposed.

`src/social/roleDescriptions.js` exports `ROLE_DETAILS` (frozen, one entry per role id plus `jesus`) and `detailedRoleDescription(roleId, { mentor })`. Each entry is 2-3 compact player-facing sentences (110-170 characters target, 190 max) covering the team and win condition, the night action, key limits and major passives. Long role compositions are split across consecutive Discord messages, so every role keeps its full description and nothing is trimmed; the first message is pinned.

- The pinned initial role-composition post uses these descriptions (duplicate roles are listed once with a count). If the list exceeds one Discord message it continues in consecutive posts headed `**Roles in this game** (continued)` with team headings repeated; every entry keeps its description and the first post is pinned.
- `/help role:<name>` shows the same text as its first **Description** section; the full Team, Win condition, What you can do and Good to know sections follow.
- When `mentor` is passed (Apprentice), a closing sentence names the mentor role inherited, for example "Your mentor is the Seer."
- Unknown ids return a neutral "Ask an admin" fallback instead of throwing.
- `src/social/briefs.js` (the role DM and `/myrole` briefing) stays deliberately short and spoiler-free; it does not use the detailed text.

## 8. Sources

- `src/engine/roles.js` — ROLES registry and helpers (`isWolfTeamMember`, `detectsAsWolf`, `countsAsWolfForVillageWin`, `countsForWolfParity`, `hasDenAccess`, `isPackKiller`).
- `src/social/help.js` — ROLE_CARDS (win, syntax, edge notes) and the Description section served by `/help role:<name>`.
- `src/social/roleDescriptions.js` — ROLE_DETAILS and `detailedRoleDescription()` used by the pinned role post and `/help`.
- `src/social/briefs.js` — ROLE_BRIEFS, the short spoiler-free role DM briefing.
- `src/runtime/game.js` — ABILITIES table and `abilitiesFor()` autocomplete filter.
- `src/engine/wincheck.js` — win-condition priority rules.
- `src/engine/autobalance.js`, `src/scheduler/lifecycle.js` — setup brackets and pre-start validation.
