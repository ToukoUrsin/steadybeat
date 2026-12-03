/* Steadybeat beat classifier: a small multilayer perceptron over beatfeat features. */
#ifndef STEADYBEAT_BEATNET_H
#define STEADYBEAT_BEATNET_H

#include "beatfeat.h"

enum { BN_N = 0, BN_S, BN_V, BN_F, BN_Q, BN_NCLASS };

extern const char BN_CLASS_CHAR[BN_NCLASS + 1];  /* "NSVFQ" */

/* Classify one beat; probs (optional) gets BN_NCLASS probabilities. Returns class. */
int beatnet_classify(const float *feat, float *probs);

/* Number of weights in the compiled-in model (0 when built without a model). */
int beatnet_nparams(void);

#endif
