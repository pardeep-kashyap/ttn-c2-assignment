/**
 * Okapi BM25, identical to Python's `rank_bm25.BM25Okapi` (k1=1.5, b=0.75, epsilon=0.25):
 *   idf(t) = ln(N - n_t + 0.5) - ln(n_t + 0.5)
 * Terms in more than half the documents get a negative idf; those are floored at
 * epsilon * (average idf over all terms, computed before flooring), as rank_bm25 does.
 */
export class BM25Okapi {
  private readonly k1 = 1.5;
  private readonly b = 0.75;
  private readonly epsilon = 0.25;
  private readonly corpusSize: number;
  private readonly avgdl: number;
  private readonly docLen: number[];
  /** Per-document term counts, built once so scoring is O(query terms x documents). */
  private readonly termFreqs: Array<Map<string, number>>;
  private readonly idf = new Map<string, number>();

  constructor(corpus: string[][]) {
    this.corpusSize = corpus.length;
    this.docLen = corpus.map((doc) => doc.length);
    this.avgdl = this.docLen.reduce((a, b) => a + b, 0) / (this.corpusSize || 1);

    const docFreq = new Map<string, number>();
    this.termFreqs = corpus.map((doc) => {
      const tf = new Map<string, number>();
      for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
      for (const term of tf.keys()) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
      return tf;
    });

    let idfSum = 0;
    const negative: string[] = [];
    for (const [term, n] of docFreq) {
      const idf = Math.log(this.corpusSize - n + 0.5) - Math.log(n + 0.5);
      this.idf.set(term, idf);
      idfSum += idf;
      if (idf < 0) negative.push(term);
    }
    const eps = this.epsilon * (idfSum / (this.idf.size || 1));
    for (const term of negative) this.idf.set(term, eps);
  }

  getScores(query: string[]): number[] {
    const scores = new Array<number>(this.corpusSize).fill(0);
    for (const term of query) {
      const idf = this.idf.get(term) ?? 0;
      if (!idf) continue;
      for (let i = 0; i < this.corpusSize; i++) {
        const tf = this.termFreqs[i]!.get(term) ?? 0;
        if (!tf) continue;
        const lenNorm = 1 - this.b + (this.b * this.docLen[i]!) / this.avgdl;
        scores[i]! += idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * lenNorm));
      }
    }
    return scores;
  }
}
