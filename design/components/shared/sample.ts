/** Demo data for the viewer prototypes. Never persisted; pages read it as-is. */
export const project = { name: "mapvendas", path: "~/code/mapvendas" };
export const projects = [project, { name: "ctools", path: "~/code/ctools" }, { name: "cdesign", path: "~/code/cdesign" }];

export const flows = [
  { id: "nova-venda", title: "Nova venda", frames: 4 },
  { id: "estoque", title: "Estoque", frames: 3 },
  { id: "onboarding", title: "Onboarding do vendedor", frames: 6 },
];

export type Status = "draft" | "queued" | "sent" | "done";
export type Comment = { id: string; page: string; element: string; text: string; status: Status; when: string };
export const comments: Comment[] = [
  { id: "c1", page: "pages/vendas/lista.tsx", element: "button.Nova venda", text: "Botão principal deveria ficar fixo no rodapé no mobile.", status: "draft", when: "agora" },
  { id: "c2", page: "pages/vendas/nova-venda.tsx", element: "h2.Cliente", text: "Trocar 'Cliente' por 'Para quem é a venda?'", status: "draft", when: "2 min" },
  { id: "c3", page: "pages/vendas/nova-venda.tsx", element: "ul.itens", text: "Mostrar subtotal por item, alinhado à direita.", status: "sent", when: "14 min" },
  { id: "c4", page: "pages/vendas/lista.tsx", element: "div.filtros", text: "Filtro por período em chips em vez de select.", status: "done", when: "ontem" },
];

export const files = [
  "pages/vendas/lista.tsx", "pages/vendas/nova-venda.tsx", "pages/vendas/confirmacao.tsx",
  "pages/estoque/produtos.tsx", "pages/estoque/produto.tsx",
  "components/ui/Button.tsx", "components/ui/Input.tsx", "components/ui/Sheet.tsx",
  "features/vendas/ItemRow.tsx", "features/vendas/ClientePicker.tsx",
];

export const frames = [
  { id: "lista", title: "Vendas", page: "pages/vendas/lista.tsx", x: 0, y: 0, kind: "list" as const },
  { id: "nova", title: "Nova venda", page: "pages/vendas/nova-venda.tsx", x: 482, y: 0, kind: "form" as const },
  { id: "cliente", title: "Selecionar cliente", page: "pages/vendas/nova-venda.tsx#venda/cliente", x: 964, y: 0, kind: "sheet" as const },
  { id: "ok", title: "Confirmação", page: "pages/vendas/confirmacao.tsx", x: 1446, y: 0, kind: "done" as const },
];
