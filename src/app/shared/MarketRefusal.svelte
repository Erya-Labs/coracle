<script lang="ts">
  import {refusalDetails, refusalReason} from "src/domain"

  // A listing or bid the marketplace's checks refused: the slot's words, then a plain sentence for
  // the reason. The library's code and its own sentence, which quote the specification, stay in a
  // collapsed "Technical details" for anyone asking for help.
  export let result
  // Said when this app has no plain words for the reason.
  export let fallback = ""

  let className = ""

  export {className as class}

  $: reason = refusalReason(result) || fallback
  $: details = refusalDetails(result)
</script>

<div class="flex flex-col gap-1 {className}">
  <p>
    <slot />{#if reason}{" "}{reason}{/if}
  </p>
  {#if details}
    <details class="text-xs text-neutral-500">
      <summary class="cursor-pointer">Technical details</summary>
      <p class="mt-1 break-words">{details}</p>
    </details>
  {/if}
</div>
