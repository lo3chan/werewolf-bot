# Werewolf Bot — Role Compendium

_Generated 2026-12-18 from the executable registries: `src/engine/roles.js` (ROLES), `src/social/help.js` (ROLE_CARDS), `src/social/roleDescriptions.js` (ROLE_DETAILS), `src/runtime/game.js` (ABILITIES), `src/engine/wincheck.js` (win rules). If code and this document disagree, the code is authoritative — regenerate from the tables above._

Every secret identity in the game is DB-only. Discord only ever sees the three public state roles: **@Werewolf Player** (the opt-in ping role toggled on the lobby card), **@Alive**, **@Dead**. Secret rooms are private threads under `#village-square`: `#wolf-den`, `#mason-lodge` (only when 2+ Masons are dealt), `#graveyard`.

## 1. Teams, alignments and who is who

| Team | Group | Wins when | Roles |
|---|---|---|---|
| Wolf Team | §4.1 | Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves; a living White Werewolf is excluded from parity | Wolf, Wolf Cub, Collaborator, Wolf Shaman (Framer), Wolf Seer (Bloodhound), Nightmare Wolf, Alpha Wolf, Silencer Wolf, Forger Wolf, Shadow Wolf |
| Village Team | §4.2 | 0 living Wolves (White Werewolf included). A living Collaborator alone does not keep the game going | Seer, Detective, Doctor, Witch, Trapper, Shaman, Mason, Psychic, Mayor, Assassin, Necromancer, Drunk, Apprentice, Villager, Arsonist, Jesus |
| Neutral / solo | §4.3 | Solo conditions (see each role) | White Werewolf, Tanner |

Three orthogonal flags drive almost every interaction:
- **wolfTeam** — counts toward wolf parity and wins with the Wolves. Collaborator: yes. White Werewolf: yes for den/maul, but excluded from wolf-win parity while alive.
- **denAccess** — shares `#wolf-den` and the pack maul vote: every wolf role except Collaborator (unless the admin enables `collaboratorDenAccess`), plus White Werewolf.
- **detectsAsWolf** — what Seer (`/act ability:inspect`) and Detective (`/act ability:investigate`) see, and what Wolf Seer (`/act ability:sniff`) reports as "detects as Wolf". Collaborator reads **Not a Wolf**; White Werewolf reads **Wolf**.

## 2. Win-condition evaluation (§8.1)

Evaluated after every death event (dawn resolution, day hanging, instant assassinate), in this priority order:
1. **Tanner instant win** — the Tanner dies on Night 3 (mode `instant`/`shared`; `off` disables it).
2. **Mutual destruction** — 0 players alive → Draw.
3. **White Werewolf solo win** — White is the only living player, or (on a betray night: every third night, 3, 6, 9...) White + 1 non-Wolf remain.
4. **Village win** — 0 living wolves, White included. A living Collaborator alone does not block it.
5. **Wolf Team win** — living wolf-team members (Collaborator included; White Werewolf excluded while alive) >= living non-Wolves.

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
| White Werewolf | `white-werewolf` | Neutral / Chaos (§4.3) | solo | yes | yes | no | yes | maul, betray |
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
| Tanner | `tanner` | Neutral / Chaos (§4.3) | solo | no | no | no | no | passive |

## 4. Role details

### §4.1 Wolf Team (Evil)

#### Wolf (`wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves. A living White Werewolf is excluded from parity.

**Command syntax:** /act ability:maul target:<player> - one pack vote per night in #wolf-den, and the live tally is posted there so the pack can see who voted for whom. After a Wolf Cub dies the next night also accepts second:<player>.

**Edge notes:** No pack vote means no maul. Repeating maul the same night replaces the pending vote instead of adding a target, and two targets are refused ("needs 1 target(s)") unless the cub bonus is armed. You cannot target yourself, a dead player, or the same player twice. The vote locks at the dawn lockout window (dawnLockoutMin, default 30 minutes before Night Start).

#### Wolf Cub (`wolf-cub`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:maul target:<player> - the same pack vote as any wolf; second:<player> only exists on the night after the cub dies.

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
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:frame` — `night` phase, 1 living player

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:frame target:<player> - one target per night, no per-game charge.

**Edge notes:** The frame makes the target read as a Wolf to inspect and to a Wolf Seer sniff until Morning Start. Framing an actual Wolf changes nothing about the result. No kill power of its own; the pack maul is the kill.

#### Wolf Seer (Bloodhound) (`wolf-seer`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:sniff` — `night` phase, 1 living player

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:sniff target:<player> - one target per night.

**Edge notes:** Returns the target exact role (not just Wolf / Not a Wolf): framing and detection do not apply, so a Collaborator shows as Collaborator. Intel only, no kill power. A Nightmare Wolf haunt on the Wolf Seer blocks the result for that night.

#### Nightmare Wolf (`nightmare-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:haunt` — `night` phase, 1 living player, cooldown 2 nights
- Default config: `{"cooldownNights": 1}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:haunt target:<player> - roleblocks the target for that night, 1-night cooldown.

**Edge notes:** Cooldown is 1 night (the following night is skipped, usable every 2 nights): after a haunt on night N the next allowed night is N+2, so consecutive haunts are refused with "on cooldown (usable every 2 nights)". Repeating haunt in the same night replaces the target instead of burning the cooldown. Blocked abilities resolve with no result (for example "haunted - no result").

#### Alpha Wolf (`alpha-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:infect` — `night` phase, 1 living player, once per game
- Default config: `{"usesPerGame": 1, "doubleAgentMason": false}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:infect target:<player> - once per game, replaces that night pack maul.

**Edge notes:** The victim is converted to Wolf instead of dying; no heal or witch save stops it — an armed trap cancels it and kills the Alpha. You cannot infect a Wolf or the White Werewolf, but a Collaborator can still be converted. Infecting a Mason revokes #mason-lodge unless Double-Agent Mode is on. An infected Tanner loses its neutral win. The second infect in a game is refused (1/game).

#### Silencer Wolf (`silencer-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:silence` — `night` phase, 1 living player, cooldown 3 nights
- Default config: `{"cooldownNights": 2}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:silence target:<player> - one target per use, 2-night cooldown.

**Edge notes:** The target loses SendMessages in #village-square for the next Day and cannot /rumor, but keeps their hanging vote. Cooldown is 2 nights (the two following nights are skipped, usable every 3 nights): after a silence on night N the next allowed night is N+3. Repeating silence in the same night replaces the target instead of burning the cooldown.

#### Forger Wolf (`forger-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:forge` — `night` phase, 1 living player, max 2/game
- Default config: `{"chargesPerGame": 2, "mode": "replace"}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:forge target:<player> text:<forged role> - both options required, 2 uses per game.

**Edge notes:** Mode "Replace Last Words" overwrites the victim last words if they are mauled that night; Forger mode instead hides the role as "Mangled Beyond Recognition". The third forge is refused with "has reached its limit (2/game)". Repeating the same night replaces the pending forge without spending a second charge.

#### Shadow Wolf (`shadow-wolf`)
Team **Wolf Team (§4.1)** · alignment `wolf` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: no

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:eclipse` — `day` phase, no target, once per game
- Default config: `{"usesPerGame": 1}`

**Win condition:** Wolf parity: living wolf-team members (Collaborator included) >= living non-wolves.

**Command syntax:** /act ability:eclipse - no target, Day phase only, once per game.

**Edge notes:** For the current Day the hanging poll goes anonymous and every living Wolf vote counts double. At night it is refused ("can only be used during the day phase") and the second use is refused (1/game). Effect lasts one Day only.

### §4.3 White Werewolf (Neutral, wolf-den access)

#### White Werewolf (`white-werewolf`)
Team **Neutral / Chaos (§4.3)** · alignment `solo` · wolf-team member: yes · den access: yes · detects as Wolf: yes · apprentice-eligible: no · kill power: yes

**Abilities**
- `/act ability:maul` — `night` phase, 1 living player
- `/act ability:betray` — `night` phase, 1 living player, every third night only (3, 6, 9...), optional

**Win condition:** Solo win: last player standing.

**Command syntax:** /act ability:maul target:<player> with the pack, plus optionally /act ability:betray target:<wolf> on every third night (3, 6, 9...) - you never have to betray.

**Edge notes:** Detects as a Wolf, shares #wolf-den and the maul vote, but is excluded from wolf parity, so the Wolves cannot win while the White Werewolf lives. Betray is optional and refused on other nights ("may only be used on every third night (Nights 3, 6, 9...)"); a heal or witch save on the target blocks it.

**Registry note:** §4.3/§8.1 r5: detects as Wolf, excluded from wolf-win parity while alive.

### §4.2 Village Team (Good)

#### Seer (`seer`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- `/act ability:inspect` — `night` phase, 1 living player

**Win condition:** Eliminate every living Wolf, including a living White Werewolf; a lone Collaborator does not block the win.

**Command syntax:** /act ability:inspect target:<player> - one target per night.

**Edge notes:** Returns Wolf or Not a Wolf. A Collaborator reads Not a Wolf and a framed player reads Wolf. A haunt blocks the result for that night. Apprentice-eligible.

#### Detective (`detective`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- `/act ability:investigate` — `night` phase, 3 distinct living players

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** /act ability:investigate first:<player> second:<player> third:<player> - all three required, once per night.

**Edge notes:** Returns Yes only when at least one of the three detects as a Wolf, never which one. Three distinct living players; you may include yourself. Apprentice-eligible.

#### Doctor (`doctor`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- `/act ability:heal` — `night` phase, 1 living player
- Default config: `{"repeatHealAllowed": false}`

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** /act ability:heal target:<player> - one target per night.

**Edge notes:** Blocks the pack maul and White betray on the target (step 5); it cannot stop an Alpha infection. Healing the same target on consecutive nights needs the doctorRepeatHeal toggle; without it the resolver ignores the repeat. Apprentice-eligible.

#### Witch (`witch`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: yes

**Abilities**
- `/act ability:witch` — `night` phase, 1 living player, once per game
- Default config: `{"potionsPerGame": 1}`

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** /act ability:witch mode:<save|kill> target:<player> - the target is the doomed victim for save and the victim of the potion for kill.

**Edge notes:** The bot pings you with the doomed maul victim at consensus only when no living Alpha Wolf can still infect; otherwise it waits for the lockout, and never pings at all on an infection night. "save" adds that player to the protection set (blocks maul and betray; aiming it at an infection target is ignored and keeps the potion); "kill" strikes a player of your choice, ignoring the Trapper but stopped by a Doctor heal. ONE potion per game (1/game): the second witch is refused with "has reached its limit (1/game)", and the resolver records witchUsed and spends the potion on the first save or kill. Apprentice-eligible.

#### Trapper (`trapper`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: yes

**Abilities**
- `/act ability:trap` — `night` phase, no target, charges from config `trapperCharges`
- Default config: `{"chargesPerGame": 1}`

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** /act ability:trap - no target; arms the trap on yourself.

**Edge notes:** Charges come from trapperCharges (default 1 per game); with none left the resolver logs "has no charges left". An armed trap negates the maul or infection and kills one random attacking wolf. A Witch kill ignores the trap. trap is the only ability that arms on yourself; the Detective may also name themselves when investigating.

**Registry note:** §5.2 st6: trap kills 1 random attacking wolf.

#### Shaman (`shaman`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities**
- `/act ability:revive` — `night` phase, 1 dead player, once per game
- Default config: `{"revivesPerGame": 1}`

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** /act ability:revive target:<dead player> - once per game, night only.

**Edge notes:** The target must be dead ("is still alive" is refused) and returns at Morning Start. Reviving a mentor whose role was already inherited returns them as Villager. The second revive in a game is refused (1/game). Apprentice-eligible.

#### Mason (`mason`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** Passive - no night action; #mason-lodge is created when two or more Masons are dealt.

**Edge notes:** Never spawns solo: pre-start validation refuses a single Mason (pairs or trios only). Alpha infection revokes lodge access unless Double-Agent Mode is on. Reads Not a Wolf.

**Registry note:** §3.2/§4.2: spawn in pairs/trios, never solo.

#### Psychic (`psychic`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** Passive - no night action; sanitized #wolf-den snippets arrive by DM.

**Edge notes:** Each snippet is stripped of names, mentions and emojis, then delivered after a random 15-45 minute delay so timing cannot be correlated with the den. The Psychic own den messages are never relayed.

#### Mayor (`mayor`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** Passive - no night action; your hanging vote counts as 2.

**Edge notes:** The weight is applied by the poll builder while the Mayor lives. Ties still mean No Lynch, and the 2-vote minimum applies to the weighted total. Apprentice-eligible.

#### Assassin (`assassin`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: yes

**Abilities**
- `/act ability:assassinate` — `any` phase, 1 living player, once per game

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** /act ability:assassinate target:<player> - usable in any phase, once per game.

**Edge notes:** The kill is instant and the Assassin becomes a Villager afterwards. It can trigger Arsonist retaliation or the Wolf Cub bonus, and it clears the victim pending action so their vote and night action never resolve. The second assassinate is refused (1/game).

**Registry note:** §4.2: instant kill, then becomes Villager.

#### Necromancer (`necromancer`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: yes · kill power: no

**Abilities** — passive (no night action).

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** Passive - no night action; #graveyard read/write access while alive.

**Edge notes:** Access is a per-player channel overwrite granted at channel creation, so a living Necromancer can confer with @Dead players. Reads Not a Wolf. Apprentice-eligible.

#### Drunk (`drunk`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).
- Default config: `{"awakenNight": 3}`

**Win condition:** Eliminate every living Wolf (once awakened the Village win condition is unchanged).

**Command syntax:** Passive - no night action; you are shown as Villager until the awaken night.

**Edge notes:** On night drunkAwakenNight (default 3) the resolver converts you to the first free role from the drunk pool (seer, detective, doctor, witch, trapper, shaman, psychic, mayor, necromancer, mason, tanner, arsonist); with no free role you stay Villager. The pick is deterministic, not random.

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

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** No night action - vote in the Day hanging poll.

**Edge notes:** The leader needs at least 2 weighted votes or nobody hangs ("min-threshold"), and a tie for first place means No Lynch. A Silencer Wolf can stop you posting in #village-square but never your vote.

#### Arsonist (`arsonist`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: yes

**Abilities**
- `/act ability:douse` — `night` phase, 1 living player, also usable during the day (arms the coming night)

**Win condition:** Eliminate every living Wolf, including a living White Werewolf. A death that takes every remaining player down can end in a Draw.

**Command syntax:** /act ability:douse target:<player> - one target, usable by day or by night while alive (a day-time douse arms the coming night).

**Edge notes:** The Arsonist keeps only one doused target at a time; a later douse overwrites the previous one. When the Arsonist dies, the living doused target dies too, and if that target is another Arsonist the effect chains. With no douse, or a dead target, there is no retaliation.

#### Jesus (`jesus`)
Team **Village Team (§4.2)** · alignment `village` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive resurrection; gains a night heal after returning.
- `/act ability:heal` — `night` phase, 1 other living player, only after rising

**Win condition:** Eliminate every living Wolf, including a living White Werewolf.

**Command syntax:** Passive while dead. Once you have risen, use `/act ability:heal player:<name>` each night to heal one other living player.

**Edge notes:** If you are killed, you rise again at the dawn three nights later. After returning you can heal one other living player each night like a Doctor (never yourself); a heal blocks the pack maul and betrayal on the target; it cannot stop an Alpha infection. Until you rise you have no night action.

### §4.3 Neutral / Chaos

#### Tanner (`tanner`)
Team **Neutral / Chaos (§4.3)** · alignment `solo` · wolf-team member: no · den access: no · detects as Wolf: no · apprentice-eligible: no · kill power: no

**Abilities** — passive (no night action).
- Default config: `{"mode": "instant"}`

**Win condition:** Solo win by dying on Night 3 (rule 1 of the win check).

**Command syntax:** Passive - no night action; manipulate the village and the wolves.

**Edge notes:** The win check only fires on night 3 with a Tanner death. Tanner mode selects instant or shared declaration; "off" disables the rule. An Alpha infection strips the neutral win.

## 5. Ability reference table

| Ability | Who can use it | Phase | Target | Limits | Notes |
|---|---|---|---|---|---|
| `maul` | any den-access role (pack killers) | night | 1 living player | — | Pack vote in #wolf-den; live tally edited there; repeating replaces the pending vote; locked by the dawn lockout window; Wolf Cub allows 2 targets on the next night only |
| `infect` | Alpha Wolf | night | 1 living player | 1/game | Turns the victim into a Wolf at dawn instead of killing them; once per game |
| `frame` | Wolf Shaman (Framer) | night | 1 living player | — | Victim detects as Wolf this night |
| `sniff` | Wolf Seer (Bloodhound) | night | 1 living player | — | Answer delivered privately at dawn |
| `haunt` | Nightmare Wolf | night | 1 living player | cooldown 2 nights | Victim's night action does nothing tonight (also blocks silencer/forger/arsonist/assassin) |
| `silence` | Silencer Wolf | night | 1 living player | cooldown 3 nights | Victim cannot speak in #village-square tomorrow; also silence-locks the Silencer role |
| `forge` | Forger Wolf | night | 1 living player | max 2/game | Forged role/last words shown on death; default mode replace, 2 charges/game |
| `eclipse` | Shadow Wolf | day | no target | 1/game | Wolf votes count double in today's hanging, ballot becomes anonymous |
| `betray` | White Werewolf | night | 1 living player | every third night (3, 6, 9...), optional | Kill a Wolf; every third night only (may keep mauling instead); heal/witch save blocks it |
| `inspect` | Seer | night | 1 living player | — | Answer at dawn: Wolf / Not a Wolf (Collaborator reads Not a Wolf) |
| `investigate` | Detective | night | 3 distinct living players | — | Yes only if at least one of the three detects as Wolf; never which |
| `heal` | Doctor, Jesus (after returning) | night | 1 living player | — | Blocks the wolf kill; consecutive heal on the same target refused unless doctorRepeatHeal |
| `witch` | Witch | night | 1 living player | 1/game | mode save (the doomed player) or kill (another victim); one potion per game |
| `trap` | Trapper | night | no target | config `trapperCharges` | Armed on yourself; kills 1 random attacking Wolf |
| `revive` | Shaman | night | 1 dead player | 1/game | Returns a dead player at the next morning (restores @Alive, removes @Dead, removes #graveyard) |
| `assassinate` | Assassin | any | 1 living player | 1/game | Instant kill any phase; then the Assassin becomes a plain Villager |
| `douse` | Arsonist | night + day | 1 living player | day or night | One doused target at a time; when the Arsonist dies, that living target dies too (chains) |
| `resurrect` | Jesus (passive) | dawn | self | once when killed | Rises at the dawn three nights after death; then gains a Doctor-style heal each night |

## 6. Setup, validation and auto-balance (§3.2)

- Minimum **4 players** in the lobby (`MIN_PLAYERS`).
- At least **1 wolf-aligned killer** (a den-access role) must be in the setup.
- **Masons never spawn solo** — a single Mason is refused; pairs or trios only, and `#mason-lodge` is created only when 2+ Masons are dealt.
- An **Apprentice** requires its mentor role in play; the mentor counts as replaced when the Apprentice inherits.
- Auto-scale brackets: 5–7 players → 1 Wolf + 1 Info + 1 Protective + Villagers; 8–10 → 2 wolf-aligned (core killer + specialist), 2 Info, Protective/Utility; 11–13 → 3 wolf-aligned and the full Village pool; 14+ → ~22–25% wolf-aligned with White Werewolf replacing one Wolf slot.
- Admin overrides (`/game start roles:...`) can force any lineup that passes the validation above.

## 7. Commands (collapsed `/act` surface)

Role powers are no longer separate slash commands. Use `/act ability:<name> [target] [target2] [target3] [player] [mode] [text]`; `ability` is optional, and bare `/act` opens your interactive action panel. The ability autocomplete only offers powers your current role can use right now (role, phase, alive, silence, cooldown, per-game limit, even-night and Wolf-Cub checks applied server-side). Admin commands: `/game`, `/config`, `/phase`, `/close`. Player social/info: `/help [role]`, `/myrole`, `/rumor`, `/lastwords`.

## 8. Detailed role descriptions (pinned post and /help)

`src/social/roleDescriptions.js` exports `ROLE_DETAILS` (frozen, one entry per role id plus `jesus`) and `detailedRoleDescription(roleId, { mentor })`. Each entry is 2-3 compact player-facing sentences (110-170 characters target, 190 max) covering the team and win condition, the night action, key limits and major passives, so a normal 8-10 role game fits Discord's 2000-character post cap.

- The pinned initial role-composition post uses these descriptions (duplicate roles are listed once with a count).
- `/help role:<name>` shows the same text as its first **Description** section; the full Team, Win condition, What you can do and Good to know sections follow.
- When `mentor` is passed (Apprentice), a closing sentence names the mentor role inherited, for example "Your mentor is the Seer."
- Unknown ids return a neutral "Ask an admin" fallback instead of throwing.
- `src/social/briefs.js` (the role DM and `/myrole` briefing) stays deliberately short and spoiler-free; it does not use the detailed text.

## 9. Sources

- `src/engine/roles.js` — ROLES registry and helpers (`isWolfTeamMember`, `detectsAsWolf`, `countsAsWolfForVillageWin`, `countsForWolfParity`, `hasDenAccess`, `isPackKiller`).
- `src/social/help.js` — ROLE_CARDS (win, syntax, edge notes) and the Description section served by `/help role:<name>`.
- `src/social/roleDescriptions.js` — ROLE_DETAILS and `detailedRoleDescription()` used by the pinned role post and `/help`.
- `src/social/briefs.js` — ROLE_BRIEFS, the short spoiler-free role DM briefing.
- `src/runtime/game.js` — ABILITIES table and `abilitiesFor()` autocomplete filter.
- `src/engine/wincheck.js` — win-condition priority rules.
- `src/engine/autobalance.js`, `src/scheduler/lifecycle.js` — setup brackets and pre-start validation.
