------------------------------- MODULE Pairing -------------------------------

EXTENDS Naturals, FiniteSets

CONSTANTS
  Codes,
  Attempts,
  Protocol,
  TagBindsShares,
  TagsCarryRole,
  PhoneCountsAttempts

ASSUME Codes # {} /\ IsFiniteSet(Codes)
ASSUME Attempts \in Nat \ {0}
ASSUME Protocol \in {"cpace", "plain"}
ASSUME TagBindsShares \in BOOLEAN
ASSUME TagsCarryRole \in BOOLEAN
ASSUME PhoneCountsAttempts \in BOOLEAN

Links == {"none", "real", "relayed", "forged"}
HonestLinks == {"real", "relayed"}
Peers == {"none", "phone", "attacker"}
Roles == {"phone", "daemon"}
NoGuess == "none"
RelayedShare == "relayed"
Guesses == Codes \cup {NoGuess, RelayedShare}
PhoneStates == {"idle", "ready", "waiting", "confirming", "stored", "failed"}
DaemonStates == {"idle", "answered", "paired", "ended"}
Tags == [code : Codes, guess : Guesses, role : Roles]

VARIABLES
  code,
  link,
  daemonPeer,
  daemonState,
  daemonAttempts,
  daemonRunGuess,
  phoneState,
  phoneEntries,
  phoneRunGuess,
  attackerTags,
  attackerKnows,
  lucky,
  daemonGuesses,
  phoneGuesses

daemon == <<daemonPeer, daemonState, daemonAttempts, daemonRunGuess>>
phone == <<phoneState, phoneEntries, phoneRunGuess>>
attacker == <<attackerTags, attackerKnows, lucky, daemonGuesses, phoneGuesses>>
vars == <<code, link, daemon, phone, attacker>>

TypeOK ==
  /\ code \in Codes
  /\ link \in Links
  /\ daemonPeer \in Peers
  /\ daemonState \in DaemonStates
  /\ daemonAttempts \in 0..Attempts
  /\ daemonRunGuess \in Guesses
  /\ phoneState \in PhoneStates
  /\ phoneEntries \in Nat
  /\ phoneRunGuess \in Guesses
  /\ attackerTags \subseteq Tags
  /\ attackerKnows \subseteq Codes
  /\ lucky \in BOOLEAN
  /\ daemonGuesses \in Nat
  /\ phoneGuesses \in Nat

Init ==
  /\ code \in Codes
  /\ link = "none"
  /\ daemonPeer = "none"
  /\ daemonState = "idle"
  /\ daemonAttempts = Attempts
  /\ daemonRunGuess = NoGuess
  /\ phoneState = "idle"
  /\ phoneEntries = 0
  /\ phoneRunGuess = NoGuess
  /\ attackerTags = {}
  /\ attackerKnows = {}
  /\ lucky = FALSE
  /\ daemonGuesses = 0
  /\ phoneGuesses = 0

PhoneMayEnter == ~PhoneCountsAttempts \/ phoneEntries < Attempts

Guessed(value) == lucky' = (lucky \/ (value = code /\ value \notin attackerKnows))

OpenHonestLink(kind) ==
  /\ kind \in HonestLinks
  /\ link = "none"
  /\ daemonPeer = "none"
  /\ link' = kind
  /\ daemonPeer' = "phone"
  /\ phoneState' = "ready"
  /\ UNCHANGED <<code, daemonState, daemonAttempts, daemonRunGuess, phoneEntries, phoneRunGuess>>
  /\ UNCHANGED attacker

OpenForgedLink ==
  /\ link = "none"
  /\ link' = "forged"
  /\ phoneState' = "ready"
  /\ UNCHANGED <<code, daemon, phoneEntries, phoneRunGuess>>
  /\ UNCHANGED attacker

AttackerJoinsDaemon ==
  /\ daemonPeer = "none"
  /\ daemonPeer' = "attacker"
  /\ UNCHANGED <<code, link, daemonState, daemonAttempts, daemonRunGuess, phone>>
  /\ UNCHANGED attacker

PhonePairsWithDaemon ==
  /\ link \in HonestLinks
  /\ phoneState = "ready"
  /\ PhoneMayEnter
  /\ daemonState = "idle"
  /\ daemonAttempts > 0
  /\ daemonAttempts' = daemonAttempts - 1
  /\ daemonState' = "paired"
  /\ phoneState' = "stored"
  /\ phoneEntries' = phoneEntries + 1
  /\ UNCHANGED <<code, link, daemonPeer, daemonRunGuess, phoneRunGuess>>
  /\ UNCHANGED attacker

PhoneSharesWithAttacker ==
  /\ link = "forged"
  /\ phoneState = "ready"
  /\ PhoneMayEnter
  /\ phoneState' = "waiting"
  /\ phoneEntries' = phoneEntries + 1
  /\ attackerKnows' = IF Protocol = "plain" THEN attackerKnows \cup {code} ELSE attackerKnows
  /\ UNCHANGED <<code, link, daemon, phoneRunGuess>>
  /\ UNCHANGED <<attackerTags, lucky, daemonGuesses, phoneGuesses>>

AttackerAnswersPhone(guess) ==
  /\ Protocol = "cpace"
  /\ phoneState = "waiting"
  /\ phoneState' = "confirming"
  /\ phoneRunGuess' = guess
  /\ attackerTags' = attackerTags \cup {[code |-> code, guess |-> guess, role |-> "phone"]}
  /\ phoneGuesses' = phoneGuesses + 1
  /\ Guessed(guess)
  /\ UNCHANGED <<code, link, daemon, phoneEntries>>
  /\ UNCHANGED <<attackerKnows, daemonGuesses>>

AttackerTestsTag(tag) ==
  /\ tag \in attackerTags
  /\ TagBindsShares => tag.guess = tag.code
  /\ tag.code \notin attackerKnows
  /\ attackerKnows' = attackerKnows \cup {tag.code}
  /\ lucky' = (lucky \/ TagBindsShares)
  /\ UNCHANGED <<code, link, daemon, phone>>
  /\ UNCHANGED <<attackerTags, daemonGuesses, phoneGuesses>>

PhoneAcceptsTag(tag) ==
  /\ tag.role = "daemon" \/ ~TagsCarryRole
  /\ tag.code = code
  /\ TagBindsShares => tag.guess = phoneRunGuess

AttackerAssignsPhone(tag) ==
  /\ link = "forged"
  /\ \/ /\ Protocol = "plain"
        /\ phoneState = "waiting"
     \/ /\ Protocol = "cpace"
        /\ phoneState = "confirming"
        /\ \/ tag \in attackerTags
           \/ /\ tag.role = "daemon"
              /\ tag.guess = phoneRunGuess
              /\ tag.code \in attackerKnows \cup {phoneRunGuess}
        /\ PhoneAcceptsTag(tag)
  /\ phoneState' = "stored"
  /\ UNCHANGED <<code, link, daemon, phoneEntries, phoneRunGuess>>
  /\ UNCHANGED attacker

AttackerRefusesPhone ==
  /\ link = "forged"
  /\ phoneState \in {"waiting", "confirming"}
  /\ phoneState' = IF PhoneMayEnter THEN "ready" ELSE "failed"
  /\ phoneRunGuess' = NoGuess
  /\ UNCHANGED <<code, link, daemon, phoneEntries>>
  /\ UNCHANGED attacker

AttackerSharesWithDaemon(guess) ==
  /\ daemonPeer = "attacker"
  /\ daemonState = "idle"
  /\ daemonAttempts > 0
  /\ guess \in Codes \cup {RelayedShare}
  /\ guess = RelayedShare => phoneState \in {"waiting", "confirming"}
  /\ daemonAttempts' = daemonAttempts - 1
  /\ daemonRunGuess' = guess
  /\ daemonGuesses' = daemonGuesses + 1
  /\ Guessed(guess)
  /\ \/ /\ Protocol = "cpace"
        /\ daemonState' = "answered"
     \/ /\ Protocol = "plain"
        /\ daemonState' = IF guess = code THEN "paired"
                          ELSE IF daemonAttempts' > 0 THEN "idle" ELSE "ended"
  /\ UNCHANGED <<code, link, daemonPeer, phone>>
  /\ UNCHANGED <<attackerTags, attackerKnows, phoneGuesses>>

AttackerConfirmsToDaemon ==
  /\ daemonPeer = "attacker"
  /\ daemonState = "answered"
  /\ daemonState' = IF daemonRunGuess = code THEN "paired"
                    ELSE IF daemonAttempts > 0 THEN "idle" ELSE "ended"
  /\ daemonRunGuess' = NoGuess
  /\ UNCHANGED <<code, link, daemonPeer, daemonAttempts, phone>>
  /\ UNCHANGED attacker

Next ==
  \/ \E kind \in HonestLinks : OpenHonestLink(kind)
  \/ OpenForgedLink
  \/ AttackerJoinsDaemon
  \/ PhonePairsWithDaemon
  \/ PhoneSharesWithAttacker
  \/ \E guess \in Codes : AttackerAnswersPhone(guess)
  \/ \E tag \in attackerTags : AttackerTestsTag(tag)
  \/ \E tag \in Tags : AttackerAssignsPhone(tag)
  \/ AttackerRefusesPhone
  \/ \E guess \in Codes \cup {RelayedShare} : AttackerSharesWithDaemon(guess)
  \/ AttackerConfirmsToDaemon

Spec == Init /\ [][Next]_vars /\ WF_vars(PhonePairsWithDaemon)

DaemonPaired(peer) == daemonState = "paired" /\ daemonPeer = peer

CodeOnlyGuessed == code \in attackerKnows => lucky

AttackerPairedOnlyByGuess == DaemonPaired("attacker") => lucky

PhoneStoresOnlyTheDaemon == (phoneState = "stored" /\ link = "forged") => lucky

PhoneAndDaemonAgree ==
  /\ (phoneState = "stored" /\ link \in HonestLinks) => DaemonPaired("phone")
  /\ DaemonPaired("phone") => (link \in HonestLinks /\ phoneEntries >= 1)

GuessesWithinAttempts == daemonGuesses <= Attempts /\ phoneGuesses <= Attempts

HonestLinkPairs == link \in HonestLinks ~> DaemonPaired("phone")

=============================================================================
