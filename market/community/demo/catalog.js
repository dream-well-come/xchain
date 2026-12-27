// UCI 官方两种文件分别按原始字节计算 SHA-256，未转换换行或表头。
export const catalog = [{
  title: 'UCI Iris',
  aliases: ['Iris', 'Iris 数据集', '鸢尾花数据集', '鸢尾花'],
  url: 'https://archive.ics.uci.edu/dataset/53/iris',
  license: 'CC BY 4.0 · R. A. Fisher (1936) · DOI 10.24432/C56C76',
  fingerprints: [
    // https://archive.ics.uci.edu/static/public/53/data.csv
    'sha256:daaeb5e3e889d07fbdd44544f5a39fe2372a07172e25899d577be0ad74df9e65',
    // https://archive.ics.uci.edu/ml/machine-learning-databases/iris/iris.data
    'sha256:6f608b71a7317216319b4d27b4d9bc84e6abd734eda7872b71a458569e2656c0',
  ],
}];
