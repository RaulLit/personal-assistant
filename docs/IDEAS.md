# Ideas

## Multi Agent Orchestration

```mermaid
flowchart TB
    subgraph Client
        A[Telegram]
        B[Discord]
        M[Any app]
    end
    subgraph Main Agent
        K[Agent] <--> L[(Database)]
    end
    subgraph Grow Agent
        C[Agent] <--> D[(Database)]
    end
    subgraph Dev Agent
        E[Agent] <--> F[(Database)]
    end
    subgraph Business Agent
        G[Agent] <--> H[(Database)]
    end
    subgraph Social Agent
        I[Agent] <--> J[(Database)]
    end
    A <--> K
    B <--> K
    M <--> K
    K <--> C
    K <--> E
    K <--> G
    K <--> I
```

### Description

Each agent is a Durable Object with its own SQLite database.

Each sub-agent handles a aspect of life, so even a small model is capable of storing and retriving information from its database. The main model asks the important questions to the sub-agents and then formulates a response to give back to the user.

### Future Scope

- We deliver this system as a service to end users.
- Automate few roles for a small business with this architecture.