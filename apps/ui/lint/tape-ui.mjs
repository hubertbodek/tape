// Oxlint JS plugin: native form controls and hand-rolled ARIA widgets in app code, where a component
// from src/components/ui (shadcn, ui-sdk-lyra style) already does the job with keyboard, focus and styles.

const ADD = "Add it with `bunx shadcn add <name>` in apps/ui if src/components/ui does not have it yet.";

const ELEMENTS = {
  select: "Use Select from @/components/ui/select.",
  textarea: "Use Textarea from @/components/ui/textarea.",
  details: "Use Accordion (or Collapsible) from @/components/ui/accordion.",
  summary: "Use AccordionTrigger from @/components/ui/accordion.",
  progress: "Use Progress from @/components/ui/progress.",
  meter: "Use Progress from @/components/ui/progress.",
  dialog: "Use Dialog from @/components/ui/dialog.",
  hr: "Use Separator from @/components/ui/separator.",
  button: "Use Button (or Toggle for a pressed state) from @/components/ui.",
};

const INPUTS = {
  checkbox: "Use Checkbox (a choice) or Switch (a setting that applies at once) from @/components/ui.",
  radio: "Use RadioGroup from @/components/ui/radio-group, or SegmentedControl for a compact row.",
  range: "Use Slider from @/components/ui/slider.",
  text: "Use Input from @/components/ui/input.",
};

const ROLES = {
  checkbox: "Checkbox",
  switch: "Switch",
  radio: "RadioGroup or SegmentedControl",
  radiogroup: "RadioGroup or SegmentedControl",
  slider: "Slider",
  tab: "Tabs",
  tablist: "Tabs",
  tabpanel: "Tabs",
  menu: "DropdownMenu",
  menuitem: "DropdownMenu",
  menuitemcheckbox: "DropdownMenu",
  menuitemradio: "DropdownMenu",
  listbox: "Select",
  option: "Select",
  combobox: "Select",
  dialog: "Dialog",
  alertdialog: "Dialog",
  tooltip: "Tooltip",
  separator: "Separator",
  progressbar: "Progress",
  toolbar: "ToggleGroup",
  tree: "a ui-sdk Tree",
};

function attr(node, name) {
  return node.attributes.find((a) => a.type === "JSXAttribute" && a.name?.name === name);
}

function literal(a) {
  if (!a?.value) return a ? "" : undefined;
  if (a.value.type === "Literal") return String(a.value.value);
  if (a.value.type === "JSXExpressionContainer" && a.value.expression.type === "Literal") return String(a.value.expression.value);
  return null;
}

// `<Item render={<button … />}>` hands a plain element to a component, which keeps its behaviour: that is allowed.
function isRenderProp(node) {
  const element = node.parent;
  const container = element?.parent;
  return (
    container?.type === "JSXExpressionContainer" && container.parent?.type === "JSXAttribute" && container.parent.name?.name === "render"
  );
}

const preferComponents = {
  meta: {
    type: "problem",
    docs: { description: "Use the shadcn components in src/components/ui instead of native controls and hand-rolled ARIA widgets." },
    schema: [],
  },
  create(context) {
    const file = context.filename ?? context.getFilename();
    if (/[\\/]components[\\/]ui[\\/]/.test(file)) return {};
    const report = (node, text) => context.report({ node, message: `${text} ${ADD}` });
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier") return;
        const tag = node.name.name;
        if (tag === "input") {
          const type = literal(attr(node, "type")) ?? "text";
          if (type === "hidden" || type === "file") return;
          report(node, `<input type="${type}">: ${INPUTS[type] ?? INPUTS.text}`);
          return;
        }
        if (ELEMENTS[tag] && !(tag === "button" && isRenderProp(node))) {
          report(node, `<${tag}>: ${ELEMENTS[tag]}`);
          return;
        }
        if (tag[0] !== tag[0].toLowerCase()) return;
        const role = literal(attr(node, "role"));
        if (role && ROLES[role])
          report(node, `role="${role}" on <${tag}>: use ${ROLES[role]} from @/components/ui (or its @ui-sdk/react part).`);
      },
    };
  },
};

export default {
  meta: { name: "tape-ui" },
  rules: { "prefer-components": preferComponents },
};
