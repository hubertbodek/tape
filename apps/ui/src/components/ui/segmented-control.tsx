import * as React from "react"
import {
  SegmentedControl as SegmentedControlPrimitive,
  SegmentedControlIndicator as SegmentedControlIndicatorPrimitive,
  SegmentedControlItem as SegmentedControlItemPrimitive,
} from "@ui-sdk/react/segmented-control"
import { type VariantProps } from "class-variance-authority"
import { cn } from "cn"

import { toggleVariants } from "@/components/ui/toggle"

// Not in the ui-sdk-lyra registry yet: a radio group drawn as toggles, sized like Toggle.
function SegmentedControl({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof SegmentedControlPrimitive>, "children"> & {
  children?: React.ReactNode
}) {
  return (
    <SegmentedControlPrimitive
      className={cn(
        "relative isolate flex w-fit items-center gap-0.5 data-vertical:flex-col",
        className
      )}
      {...props}
    >
      <SegmentedControlIndicatorPrimitive className="absolute top-(--segmented-control-indicator-top) left-(--segmented-control-indicator-left) -z-10 h-(--segmented-control-indicator-height) rounded-md w-(--segmented-control-indicator-width) bg-muted transition-[left,top,width,height] duration-150 ease-out not-data-visible:hidden data-[activation-direction=none]:transition-none motion-reduce:transition-none" />
      {children}
    </SegmentedControlPrimitive>
  )
}

function SegmentedControlItem({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SegmentedControlItemPrimitive> &
  Pick<VariantProps<typeof toggleVariants>, "size">) {
  return (
    <SegmentedControlItemPrimitive
      className={cn(
        toggleVariants({ variant: "default", size }),
        "text-muted-foreground hover:bg-transparent data-checked:text-foreground",
        className
      )}
      {...props}
    />
  )
}

export { SegmentedControl, SegmentedControlItem }
