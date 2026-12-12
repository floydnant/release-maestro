---
name: codebase-design
description: Design maintainable modules during implementation and review. Use when placing a bug fix, changing module responsibilities or interfaces, choosing seams, improving testability, or when another skill needs the deep-module vocabulary.
---

# Codebase Design

Design **deep modules**: a lot of behaviour behind a small interface, placed at a clean seam, testable through that interface. Use this language and these principles wherever code is being designed or restructured. The aim is leverage for callers, locality for maintainers, and testability for everyone.

## During implementation

Read the owning code, its callers, relevant context documents, the ADR index, and accepted
ADRs before placing a bug fix or changing a module's responsibilities or interface. Use these
questions while designing and before declaring the change complete:

- What causes the problem, and which module owns the rule? Fix it there so callers benefit from
  the same correction. A caller-specific workaround needs a real caller-specific requirement.
- What must callers know after the change? Keep implementation details, validation, and ordering
  inside their owner where possible. An interface should remove work from callers.
- Where would another change to this same rule land? Keep its knowledge together. Check for
  duplicated decisions, parallel data models, and state that several modules must synchronize.
- Does each new module or option earn its complexity for the current requirement? Use the
  deletion test. Prefer direct code when an abstraction only passes work through.
- Can verification exercise the changed behavior through the module's interface? Include the
  real failing sequence for a bug fix. Passing a test for a local special case does not prove that
  the owning rule is correct.

Reach for the relevant principle when these questions expose a design choice:

- [Redesign from first principles](../principle-redesign-from-first-principles/SKILL.md) when a
  requirement no longer fits the existing model or interface.
- [Foundational thinking](../principle-foundational-thinking/SKILL.md) for data shapes and shared state.
- [Boundary discipline](../principle-boundary-discipline/SKILL.md) for parsing, errors, and adapters.
- [Type system discipline](../principle-type-system-discipline/SKILL.md) for valid states and contracts.
- [Laziness protocol](../principle-laziness-protocol/SKILL.md) for layers and abstractions.
- [Exhaust the design space](../principle-exhaust-the-design-space/SKILL.md) for choices without a
  clear repository precedent.
- [Make operations idempotent](../principle-make-operations-idempotent/SKILL.md) for retried operations.

Keep the redesign scoped to the current need. Refactor the owner and affected callers when that
removes the cause or makes the requirement fit coherently. Leave unrelated cleanup and hypothetical
extensions for separate work. Offer an ADR only when the decision meets
[all three criteria](../domain-modeling/SKILL.md#offer-adrs-sparingly). Stop and report conflicts
with accepted ADRs before implementing the change. Judge the resulting design, not the size of the diff.

## Glossary

Use these terms exactly: don't substitute "component," "service," "API," or "boundary." Consistent language is the whole point.

**Module**: anything with an interface and an implementation. Deliberately scale-agnostic: a function, class, package, or tier-spanning slice. _Avoid_: unit, component, service.

**Interface**: everything a caller must know to use the module correctly: the type signature, but also invariants, ordering constraints, error modes, required configuration, and performance characteristics. _Avoid_: API, signature (too narrow, they refer only to the type-level surface).

**Implementation**: what's inside a module, its body of code. Distinct from **Adapter**: a thing can be a small adapter with a large implementation (a Postgres repo) or a large adapter with a small implementation (an in-memory fake). Reach for "adapter" when the seam is the topic; "implementation" otherwise.

**Depth**: leverage at the interface. The amount of behaviour a caller (or test) can exercise per unit of interface they have to learn. A module is **deep** when a large amount of behaviour sits behind a small interface, **shallow** when the interface is nearly as complex as the implementation.

**Seam** _(Michael Feathers)_: a place where you can alter behaviour without editing in that place; the _location_ at which a module's interface lives. Where to put the seam is its own design decision, distinct from what goes behind it. _Avoid_: boundary (overloaded with DDD's bounded context).

**Adapter**: a concrete thing that satisfies an interface at a seam. Describes _role_ (what slot it fills), not substance (what's inside).

**Leverage**: what callers get from depth. More capability per unit of interface they learn. One implementation pays back across N call sites and M tests.

**Locality**: what maintainers get from depth. Change, bugs, knowledge, and verification concentrate in one place rather than spreading across callers. Fix once, fixed everywhere.

## Deep vs shallow

**Deep module** = small interface + lots of implementation:

```
┌─────────────────────┐
│   Small Interface   │  ← Few methods, simple params
├─────────────────────┤
│                     │
│  Deep Implementation│  ← Complex logic hidden
│                     │
└─────────────────────┘
```

**Shallow module** = large interface + little implementation (avoid):

```
┌─────────────────────────────────┐
│       Large Interface           │  ← Many methods, complex params
├─────────────────────────────────┤
│  Thin Implementation            │  ← Just passes through
└─────────────────────────────────┘
```

When designing an interface, ask:

- Can I reduce the number of methods?
- Can I simplify the parameters?
- Can I hide more complexity inside?

## Principles

- **Depth is a property of the interface, not the implementation.** A deep module can be internally composed of small, mockable, swappable parts; they just aren't part of the interface. A module can have **internal seams** (private to its implementation, used by its own tests) as well as the **external seam** at its interface.
- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If complexity reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If you want to test _past_ the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a seam unless something actually varies across it.

## Designing for testability

Good interfaces make testing natural:

1. **Accept dependencies, don't create them.**

    ```typescript
    // Testable
    function processOrder(order, paymentGateway) {}

    // Hard to test
    function processOrder(order) {
        const gateway = new StripeGateway()
    }
    ```

2. **Return results, don't produce side effects.**

    ```typescript
    // Testable
    function calculateDiscount(cart): Discount {}

    // Hard to test
    function applyDiscount(cart): void {
        cart.total -= discount
    }
    ```

3. **Small surface area.** Fewer methods = fewer tests needed. Fewer params = simpler test setup.

## Relationships

- A **Module** has exactly one **Interface** (the surface it presents to callers and tests).
- **Depth** is a property of a **Module**, measured against its **Interface**.
- A **Seam** is where a **Module**'s **Interface** lives.
- An **Adapter** sits at a **Seam** and satisfies the **Interface**.
- **Depth** produces **Leverage** for callers and **Locality** for maintainers.

## Rejected framings

- **Depth as ratio of implementation-lines to interface-lines** (Ousterhout): rewards padding the implementation. We use depth-as-leverage instead.
- **"Interface" as the TypeScript `interface` keyword or a class's public methods**: too narrow: interface here includes every fact a caller must know.
- **"Boundary"**: overloaded with DDD's bounded context. Say **seam** or **interface**.

## Going deeper

- **Deepening a cluster given its dependencies**, see [DEEPENING.md](DEEPENING.md): dependency categories, seam discipline, and replace-don't-layer testing.
- **Exploring alternative interfaces**, see [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md): spin up parallel sub-agents to design the interface several radically different ways, then compare on depth, locality, and seam placement.
