# A classifier handles 30% of requests. Where are the savings?

In A, all requests reach the LLM pool. In B, a cheaper classifier answers 30% of requests before they reach the router. Both runs rent three nodes.

| Across five seeds | A · Without classifier | B · With classifier |
| --- | ---: | ---: |
| Mean pool utilization | 80.4% | 47.2% |
| Peak pool load | 95.7% | 56.6% |
| Nodes needed at the utilization target | ≥ 4 | 3 |
| Hourly cost | 15.00 | 16.44 |

The classifier frees about a third of the pool's capacity. With the same three nodes running, its fee increases the hourly bill by 9.6%, while dropping peak pool load from 95.7% to 56.6% so three nodes stay comfortably within the 75% sizing target instead of needing a fourth.

Run the classifier on pools of three and two nodes to check whether a node can be removed.

```sh
node cli.js compare cases/classifier-frees-capacity/scenario.json \
  --set "Classifier.resolvePct=30" --set-b "pool:@llm=2"
```

The two-node run costs 11.44 per hour, about 30% less, but its mean peak utilization reaches 99.8% and TTFT p95 jumps from 0.35 s to 3.34 s. Here the classifier pays off by avoiding a fourth node rather than shrinking to two.

The classifier's resolution rate and price are synthetic assumptions. The model treats each answer it gives as successful. The cost of an incorrect answer could outweigh the savings.

```sh
node cli.js case run cases/classifier-frees-capacity
```
