# A classifier handles 30% of requests. Where are the savings?

In A, all requests reach the LLM pool. In B, a cheaper classifier answers 30% of requests before they reach the router. Both runs rent three nodes.

| Across five seeds | A · Without classifier | B · With classifier |
| --- | ---: | ---: |
| Mean pool utilization | 59.6% | 38.4% |
| Nodes needed at the utilization target | 3 | 2 |
| Hourly cost | 15.00 | 16.44 |

The classifier frees about a third of the pool's capacity. With the same three nodes running, its fee increases the hourly bill by 9.6%. The extra capacity can absorb growth or let the operator remove a node.

Run the classifier on pools of three and two nodes to check the sizing estimate.

```sh
node cli.js compare cases/classifier-frees-capacity/scenario.json \
  --set "Classifier.resolvePct=30" --set-b "pool:@llm=2"
```

The two-node run costs 11.44 per hour, about 30% less. Its mean peak utilization reaches 76.3%, just above the 75% sizing target.

The classifier's resolution rate and price are synthetic assumptions. The model treats each answer it gives as successful. The cost of an incorrect answer could outweigh the savings.

```sh
node cli.js case run cases/classifier-frees-capacity
```
