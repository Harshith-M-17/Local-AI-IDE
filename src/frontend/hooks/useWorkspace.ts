import { useEffect, useState } from "react";
import { api } from "../../api/client.js";

export type TreeNode = {
  name: string;
  path: string;
  kind: "file" | "folder";
  children?: TreeNode[];
};

function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode[] = [];

  for (const filePath of paths) {
    const segments = filePath.split("/");
    let branch = root;
    let parentPath = "";

    segments.forEach((name, index) => {
      const path = parentPath ? `${parentPath}/${name}` : name;
      const isFile = index === segments.length - 1;
      let node = branch.find((item) => item.name === name);

      if (!node) {
        node = {
          name,
          path,
          kind: isFile ? "file" : "folder",
          ...(isFile ? {} : { children: [] }),
        };
        branch.push(node);
      }

      if (!isFile) {
        branch = node.children!;
      }
      parentPath = path;
    });
  }

  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.children) sort(node.children);
    }
  };

  sort(root);
  return root;
}

export function useWorkspace() {
  const [truncated, setTruncated] = useState(false);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listFiles();
      setTree(buildTree(response.files));
      setTruncated(response.truncated === true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to load files.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  return { tree, loading, error, truncated, refresh };
}
