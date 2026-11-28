---
title: Principles
description: The product principles behind how Stendar treats your agents, your controls, and your keys.
sidebar:
  order: 1
---

Stendar is built on a small set of principles that shape every default, control, and label you encounter. They are stated plainly here so you can hold the product to them.

## Provenance, not certification

- Nothing, including official connectors that Stendar wrote, is framed as "verified correct," "safe," or "trusted." Stendar is fallible.
- The honest signal is **provenance**: who authored, maintains, and tested an artifact, and against what version. Stendar surfaces that as neutral information so you make your own risk call.
- Labels are factual, such as "Added by Stendar" or "Added by you". They are not guarantees. A provenance or verification stamp is informational only and never unlocks extra capability.

## Controls, not gates: you are sovereign

- You are capable and you accept your own risk. Stendar's job is to give you the richest possible set of controls and make risk **legible**, not to decide for you.
- Stendar ships protective **defaults**, but **every default is a toggle**. It will not arbitrarily lock, cap, or forbid an action you want to take.
- The pattern is a protective default plus a clear warning plus a one-step override. It is never a hard gate, a mandatory approval you cannot disable, or a capability lockout.
- Detection and assist features (heuristics, risk flags, classifiers) inform you and default to the protective choice; they never block you when you choose to proceed.

## Custody and locality

- The durable promise is the one you can verify yourself: **your keys stay on your machine; execution happens on your machine.**
- Policy evaluation, secrets, execution, and your audit log stay local. The app sends nothing to Stendar Corp. unless you turn on the Stendar-operated relay for a [paired phone](/guides/paired-phones/). That relay forwards end-to-end encrypted traffic that it cannot read, and it sees connection metadata such as IP addresses.
- Agents can only propose. A proposal goes ahead without your decision at the terminal only where you set that up yourself: a policy rule that allows it, a Telegram chat that you connected and turned decisions on for, or a bounded standing authorization. Your local daemon still checks, executes, and audits every such decision.
