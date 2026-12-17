# nenya (prebuilt)

Prebuilt JavaScript distribution of [nenya-core](https://github.com/Erya-Labs/nenya), the
reference implementation of the NENYA-1 marketplace spec. Built from commit
`cc7c5c30311de8686c5cfe098596ffc0c3428dec` (branch `attack-fixes`, NENYA-1 revision 1.18) with:

    ./gradlew :nenya-core:jsNodeProductionLibraryDistribution

and copied verbatim from `nenya-core/build/dist/js/productionLibrary/`. Nothing here is
hand-edited; `nenya.d.ts` is the API. The marketplace views call this library for every
decode, build and check — the client never reimplements a marketplace rule.
